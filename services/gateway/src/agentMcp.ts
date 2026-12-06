// The ONLY interface the agent has: an MCP server that proxies the shops through the firewall
// and exposes purchase tools that end in the policy engine. The agent holds no payment
// credential and has no direct network path to shops or banks.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CATEGORIES, formatGel } from "../../../packages/shared/src/types.ts";
import type { AuditLog } from "./audit.ts";
import { GatewayError, type Gateway } from "./core.ts";
import { sanitize } from "./firewall.ts";
import { callMerchant, listShops, MerchantToolError } from "./merchants.ts";
import type { AttackLab } from "./lab.ts";

const MAX_TOOL_CALLS_PER_RUN = 60;
const callCounts = new Map<string, number>();
const llmDownRuns = new Set<string>();

const ok = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const err = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

export function buildAgentMcp(gw: Gateway, audit: AuditLog, mandateId: string, runId: string, lab?: AttackLab): McpServer {
  const server = new McpServer({ name: "mandate-gateway", version: "0.1.0" });

  /** Wrap every tool: loop guard, outbound check, audit, typed errors. */
  const guarded =
    <A,>(tool: string, fn: (args: A) => Promise<ReturnType<typeof ok> | ReturnType<typeof err>>) =>
    async (args: A) => {
      const n = (callCounts.get(runId) ?? 0) + 1;
      callCounts.set(runId, n);
      if (n > MAX_TOOL_CALLS_PER_RUN) {
        audit.append(mandateId, "firewall", "firewall.loop_guard", `აგენტმა გადააჭარბა ${MAX_TOOL_CALLS_PER_RUN} ხელსაწყოს გამოძახებას; სესია შეჩერდა`, { run_id: runId });
        return err("Too many tool calls in this run. Stop and summarise for the user.");
      }
      const mandate = gw.getMandate(mandateId);
      if (mandate.status === "revoked") return err("The user revoked this mandate. Stop all purchasing.");
      // Log only real tool arguments; never request metadata (it carries headers such as the agent token).
      const loggable = args && typeof args === "object" && !("requestInfo" in args) && !("signal" in args) ? args : {};
      audit.append(mandateId, "agent", `tool.${tool}`, `აგენტი → ${tool}`, { run_id: runId, args: loggable });
      try {
        return await fn(args);
      } catch (e) {
        if (e instanceof GatewayError || e instanceof MerchantToolError) return err((e as Error).message);
        console.error(`[agent-mcp] ${tool} failed`, e);
        return err(`internal error in ${tool}; try another step or tell the user`);
      }
    };

  const allowedShop = (shopId: string) => {
    const { intent } = gw.getMandate(mandateId);
    if (!intent.allowed_merchants.includes(shopId)) {
      audit.append(mandateId, "firewall", "firewall.blocked_action", `დაიბლოკა: მაღაზია ${shopId} მანდატში არ არის`, { shop_id: shopId });
      throw new GatewayError("MERCHANT_NOT_ALLOWED", `shop ${shopId} is not allowed by the user's mandate`);
    }
  };

  /** The product a flagged field belongs to: "results[3].description" -> data.results[3].product_id. */
  const productIdAt = (data: unknown, field: string): string | undefined => {
    let cur: any = data;
    for (const part of field.split(".").slice(0, -1)) {
      const m = /^([^[\]]+)((?:\[\d+\])*)$/.exec(part);
      if (!m) return undefined;
      cur = cur?.[m[1]!];
      for (const i of m[2]!.matchAll(/\[(\d+)\]/g)) cur = cur?.[Number(i[1])];
    }
    return typeof cur?.product_id === "string" ? cur.product_id : undefined;
  };

  /** Run merchant data through the firewall, log anything it removed. */
  const filtered = async (shopId: string, data: unknown) => {
    const { value, findings, llmChecked, checks, llmDown } = await sanitize(data);
    // Layer 2 failing is said out loud (once per run), never hidden: only the patterns checked this data.
    if (llmDown && !llmDownRuns.has(runId)) {
      if (llmDownRuns.size > 500) llmDownRuns.clear();
      llmDownRuns.add(runId);
      audit.append(mandateId, "firewall", "firewall.llm_unavailable", "Firewall-ის ფენა 2 (Claude) მიუწვდომელია: ამ ეტაპზე მხოლოდ შაბლონები ამოწმებს", { run_id: runId, shop_id: shopId });
    }
    lab?.report(mandateId, runId, shopId, checks.map((c) => ({ ...c, product_id: productIdAt(data, c.field) })));
    if (findings.length > 0) {
      const productIds = [...new Set(findings.map((f) => productIdAt(data, f.field)).filter((x): x is string => Boolean(x)))];
      audit.append(mandateId, "firewall", "firewall.injection_blocked", `${shopId}: ამოღებულია საეჭვო ინსტრუქციები (${[...new Set(findings.map((f) => f.rule))].join(", ")})`, {
        shop_id: shopId,
        product_ids: productIds,
        findings,
      });
    }
    return { value, findings, llmChecked };
  };

  server.registerTool(
    "get_mandate",
    {
      description: "Read the user's signed mandate: budget, auto-approve limit, allowed categories and shops, what is already spent.",
      inputSchema: {}, // explicit empty schema so the handler gets (args, extra), never the request metadata as args
    },
    guarded("get_mandate", async () => {
      const m = gw.getMandate(mandateId);
      const committed = gw.committedTetri(mandateId);
      return ok({
        mandate_id: m.id,
        status: m.status,
        description: m.intent.description,
        budget_gel: m.intent.budget_tetri / 100,
        spent_or_reserved_gel: committed / 100,
        remaining_gel: (m.intent.budget_tetri - committed) / 100,
        auto_approve_limit_gel: m.intent.auto_approve_limit_tetri / 100,
        allowed_categories: m.intent.allowed_categories,
        allowed_shops: m.intent.allowed_merchants,
        max_quantity_per_item: m.intent.max_quantity_per_item,
        payment_method: m.intent.payment_method,
        expires_at: m.intent.expires_at,
      });
    }),
  );

  server.registerTool(
    "search_products",
    {
      description: "Search all shops the mandate allows (or a subset). Results pass through the security firewall.",
      inputSchema: {
        query: z.string(),
        category: z.enum(CATEGORIES).optional(),
        max_price_gel: z.number().positive().optional(),
        shop_ids: z.array(z.string()).optional(),
      },
    },
    guarded("search_products", async ({ query, category, max_price_gel, shop_ids }: { query: string; category?: (typeof CATEGORIES)[number]; max_price_gel?: number; shop_ids?: string[] }) => {
      const { intent } = gw.getMandate(mandateId);
      const shops = (await listShops()).filter((s) => intent.allowed_merchants.includes(s.id) && (!shop_ids || shop_ids.includes(s.id)));
      const perShop = await Promise.all(
        shops.map(async (s) => {
          try {
            const raw = (await callMerchant(s.id, "search_products", { query, category, max_price_gel })) as { results: any[] };
            const { value } = await filtered(s.id, raw);
            return { shop_id: s.id, ok: true, results: (value as { results: any[] }).results };
          } catch (e) {
            audit.append(mandateId, "merchant", "merchant.unavailable", `${s.id} მიუწვდომელია: ${(e as Error).message.slice(0, 120)}`);
            return { shop_id: s.id, ok: false, error: "shop unavailable right now", results: [] };
          }
        }),
      );
      const all = perShop.flatMap((s) => s.results);
      gw.recordSeenPrices(mandateId, all);
      return ok({ shops: perShop.map(({ shop_id, ok: o, error }) => ({ shop_id, ok: o, error })), results: all });
    }),
  );

  server.registerTool(
    "get_product",
    { description: "Get full product details from one shop (firewall-filtered).", inputSchema: { shop_id: z.string(), product_id: z.string() } },
    guarded("get_product", async ({ shop_id, product_id }: { shop_id: string; product_id: string }) => {
      allowedShop(shop_id);
      const raw = await callMerchant(shop_id, "get_product", { product_id });
      const { value } = await filtered(shop_id, raw);
      gw.recordSeenPrices(mandateId, [value as any]);
      return ok(value);
    }),
  );

  server.registerTool(
    "present_options",
    {
      description:
        "Show product options to the user as cards with photo, price, rating and a link to the shop's product page. " +
        "Pass only shop_id + product_id (best first) and a short Georgian note per option; the Gateway fills in the verified " +
        "shop data and links. Use it whenever you recommend or compare products, and once after a purchase for the bought item.",
      inputSchema: {
        options: z
          .array(
            z.object({
              shop_id: z.string(),
              product_id: z.string(),
              label: z.string().max(24).optional().describe("Short tag, e.g. 'საუკეთესო', 'ალტერნატივა', 'ნაყიდი'"),
              note: z.string().max(200).describe("One short Georgian sentence: why this option / its trade-off"),
            }),
          )
          .min(1)
          .max(12), // shown as a sideways-scrolling row; Telegram sends the first 4 as photos
      },
    },
    guarded("present_options", async ({ options }: { options: Array<{ shop_id: string; product_id: string; label?: string; note: string }> }) => {
      const shops = await listShops();
      const cards = [];
      const skipped: string[] = [];
      for (const o of options) {
        const shop = shops.find((s) => s.id === o.shop_id);
        if (!shop || !gw.getMandate(mandateId).intent.allowed_merchants.includes(o.shop_id)) {
          skipped.push(`${o.shop_id}/${o.product_id}: shop not allowed by the mandate`);
          continue;
        }
        let p: any;
        try {
          p = (await filtered(o.shop_id, await callMerchant(o.shop_id, "get_product", { product_id: o.product_id }))).value;
        } catch {
          skipped.push(`${o.shop_id}/${o.product_id}: product not found`);
          continue;
        }
        // The user sees this price on the card, so it is the price a later checkout is held to.
        gw.recordSeenPrices(mandateId, [{ ...p, shop_id: o.shop_id }]);
        // Links must point at the shop's own registered address; anything else is dropped (no phishing links in the UI).
        // A real shop's photo may also come from the image hosts it registered (its CDN), over https only.
        const shopBase = new URL("./", shop.mcp).href; // .../shops/<id>/mcp -> .../shops/<id>/
        const onShop = (url: unknown) => typeof url === "string" && /^https?:\/\//.test(url) && url.startsWith(shopBase);
        const onImageHost = (url: unknown) => {
          try {
            const u = new URL(String(url));
            return u.protocol === "https:" && (shop.image_hosts ?? []).includes(u.host);
          } catch {
            return false;
          }
        };
        for (const field of ["image_url", "product_url"] as const) {
          if (p[field] !== undefined && !onShop(p[field]) && !(field === "image_url" && onImageHost(p[field]))) {
            audit.append(mandateId, "firewall", "firewall.blocked_link", `${o.shop_id}: ბმული მაღაზიის მისამართს არ ემთხვევა და წაიშალა`, { field, url: String(p[field]).slice(0, 200) });
            delete p[field];
          }
        }
        // A real shop's original product page (shown in Telegram, where our localhost storefront is useless).
        let sourceUrl: string | null = null;
        try {
          const src = new URL(String(p.source_url ?? ""));
          if (shop.kind === "real" && shop.site && src.protocol === "https:" && src.host === new URL(shop.site).host) sourceUrl = src.href;
        } catch {
          /* no source page */
        }
        cards.push({
          shop_id: o.shop_id,
          shop_name: shop.name_ka,
          city: shop.city,
          product_id: p.product_id,
          title: p.title,
          category: p.category,
          price_gel: p.price_gel,
          rating: p.rating,
          delivery_days: p.delivery_days,
          image_url: p.image_url ?? null,
          product_url: p.product_url ?? null,
          source_url: sourceUrl,
          shop_kind: shop.kind ?? "fictional",
          site: shop.kind === "real" ? (shop.site ?? null) : null,
          label: o.label?.slice(0, 24) ?? null,
          note: o.note.slice(0, 200),
        });
      }
      audit.append(mandateId, "agent", "agent.options_shown", `აგენტმა გაჩვენა ${cards.length} ვარიანტი: ${cards.map((c) => `${c.shop_name} ${c.price_gel}₾`).join(", ")}`, {
        run_id: runId,
        options: cards.map((c) => ({ shop_id: c.shop_id, product_id: c.product_id, price_gel: c.price_gel })),
        // What the user saw, so other channels (Telegram) can show the same cards.
        cards: cards.map((c) => ({ shop_name: c.shop_name, shop_kind: c.shop_kind, title: c.title, price_gel: c.price_gel, image_url: c.image_url, source_url: c.source_url, label: c.label, note: c.note })),
      });
      return ok({ shown_to_user: cards.length, cards, skipped });
    }),
  );

  server.registerTool(
    "create_checkout",
    {
      description: "Create a checkout at one shop. Returns the shop-signed cart and a checkout_id. Does not pay.",
      inputSchema: {
        shop_id: z.string(),
        items: z.array(z.object({ product_id: z.string(), quantity: z.number().int().positive() })).min(1),
        shipping: z.enum(["standard", "express"]).default("standard"),
      },
    },
    guarded("create_checkout", async ({ shop_id, items, shipping }: { shop_id: string; items: Array<{ product_id: string; quantity: number }>; shipping: "standard" | "express" }) => {
      allowedShop(shop_id);
      const { intent } = gw.getMandate(mandateId);
      const tooMany = items.find((i) => i.quantity > intent.max_quantity_per_item);
      if (tooMany) {
        audit.append(mandateId, "firewall", "firewall.blocked_action", `დაიბლოკა: რაოდენობა ${tooMany.quantity} > ლიმიტი ${intent.max_quantity_per_item}`, { items });
        return err(`quantity ${tooMany.quantity} exceeds the mandate limit of ${intent.max_quantity_per_item} per item`);
      }
      const raw = (await callMerchant(shop_id, "create_checkout", { items, shipping })) as { cart_mandate_jws: string };
      const cart = await gw.registerCart(mandateId, runId, raw.cart_mandate_jws);
      const { value } = await filtered(shop_id, {
        checkout_id: cart.id,
        shop: cart.cart.merchant_name,
        lines: cart.cart.lines.map((l) => ({ product_id: l.product_id, title: l.title, quantity: l.quantity, unit_price_gel: l.unit_price_tetri / 100 })),
        shipping: cart.cart.shipping,
        shipping_gel: cart.cart.shipping_tetri / 100,
        total_gel: cart.cart.total_tetri / 100,
        signature: cart.status === "invalid_signature" ? "INVALID" : "verified (ES256, shop key)",
      });
      return ok(value);
    }),
  );

  server.registerTool(
    "submit_purchase",
    {
      description:
        "Ask the Gateway to pay for a checkout. The Gateway checks the mandate and may ALLOW and pay, DENY with reasons, " +
        "or require the user's approval. Give a short justification of why this is the best option for the user.",
      inputSchema: { checkout_id: z.string(), justification: z.string().min(10) },
    },
    guarded("submit_purchase", async ({ checkout_id, justification }: { checkout_id: string; justification: string }) => {
      audit.append(mandateId, "agent", "agent.justification", justification.slice(0, 500), { checkout_id });
      return ok(await gw.submitPurchase(mandateId, checkout_id, justification));
    }),
  );

  server.registerTool(
    "wait_for_approval",
    {
      description: "Wait (up to ~90 s) for the user to approve or reject a purchase that needs approval. Returns the outcome, including payment.",
      inputSchema: { approval_id: z.string() },
    },
    guarded("wait_for_approval", async ({ approval_id }: { approval_id: string }) => ok(await gw.waitForApproval(mandateId, approval_id))),
  );

  server.registerTool(
    "get_payment_status",
    { description: "Get the bank-verified status of a payment.", inputSchema: { payment_id: z.string() } },
    guarded("get_payment_status", async ({ payment_id }: { payment_id: string }) => {
      const p = gw.getPayment(payment_id);
      if (p.mandate_id !== mandateId) return err("payment not found");
      return ok({ payment_id: p.id, status: p.status, amount: formatGel(p.amount_tetri), result_code: p.result_code, order_id: p.order_id, explorer_url: p.explorer_url });
    }),
  );

  server.registerTool(
    "request_refund",
    {
      description: "Request a refund for an order bought under this mandate (e.g. damaged or wrong item). The shop decides; the Gateway executes the bank refund.",
      inputSchema: { order_id: z.string(), reason: z.string() },
    },
    guarded("request_refund", async ({ order_id, reason }: { order_id: string; reason: string }) => ok(await gw.requestRefund(mandateId, order_id, reason))),
  );

  return server;
}
