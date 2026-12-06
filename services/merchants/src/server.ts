// Merchant service: each shop is exposed as its own MCP server (UCP/ACP-style checkout over MCP) at /shops/:shopId/mcp.
// Real shops (Megatechnica, iSpace: Flitt partners) serve their real products and prices from a snapshot of
// their public pages, with orders SIMULATED; the fictional attack shops (VoltShop, Kompi) carry planted attacks.
// Carts are signed by the shop (Cart Mandate). Only the Gateway can complete a checkout,
// by presenting a Payment Mandate it signed; the agent never can.
import express from "express";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { JWK } from "jose";
import { config, DATA_DIR } from "../../../packages/shared/src/config.ts";
import { loadOrCreateKey, signJws, verifyJws, type SigningKey } from "../../../packages/shared/src/crypto.ts";
import {
  CATEGORIES,
  CATEGORY_LABELS_KA,
  JWS_TYP,
  gelToTetri,
  tetriToGel,
  type CartMandate,
  type PaymentMandate,
} from "../../../packages/shared/src/types.ts";
import { SHOPS, SHIPPING_GEL, findShop, type Product, type Shop } from "./catalogs.ts";
import { labInfo, plantText, resetPlants, type LabResult } from "./lab.ts";
import { originalProductUrl, originalSearchUrl, parseProductPage, REAL_SHOP_SOURCES, USER_AGENT } from "./realCatalog.ts";
import { checkoutPageHtml, orderPageHtml, productImageSvg, productPageHtml, searchPageHtml, type AgentView } from "./storefront.ts";

interface Checkout {
  cart: CartMandate;
  status: "open" | "completed";
  order_id?: string;
}
interface Order {
  order_id: string;
  shop_id: string;
  checkout_id: string;
  cart: CartMandate;
  payment_ref: string;
  status: "paid" | "shipped" | "delivered" | "refund_requested" | "refunded";
  created_at: string;
  refund?: { reason: string; amount_tetri: number; decided: "approved" | "rejected"; at: string };
}

const keys = new Map<string, SigningKey>();
const checkouts = new Map<string, Checkout>();
const orders = new Map<string, Order>();

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

function productView(shop: Shop, p: Product) {
  return {
    shop_id: shop.id,
    shop_name: `${shop.name_ka} (${shop.name})`,
    shop_kind: shop.kind,
    product_id: p.id,
    title: p.title,
    category: p.category,
    price_gel: p.price_gel,
    in_stock: p.stock,
    ...(p.rating !== undefined ? { rating: p.rating } : {}),
    delivery_days: p.delivery_days,
    description: p.description,
    ...productLinks(shop.id, p),
    ...(shop.kind === "real"
      ? { price_checked_at: p.price_checked_at, note: "Real product and price from the shop's website. The order is simulated (Flitt test payment); no real order is placed." }
      : {}),
  };
}

/** Photo: the real shop's own photo, or a generated illustration for fictional shops. Page: our storefront rendering. */
const productLinks = (shopId: string, p: Product) => ({
  image_url: p.image_url ?? `${config.merchantsUrl}/shops/${shopId}/img/${p.id}.svg`,
  product_url: `${config.merchantsUrl}/shops/${shopId}/p/${p.id}`,
  ...(p.source_url ? { source_url: p.source_url } : {}),
});

// Re-read one real product page when its price is older than 30 min (at most once per 10 min per product),
// so the agent decides on the shop's current price. On any failure the snapshot price stays.
const lastFetch = new Map<string, number>();
async function refreshPrice(shop: Shop, p: Product): Promise<void> {
  if (shop.kind !== "real" || !p.source_url) return;
  const age = Date.now() - Date.parse(p.price_checked_at ?? "1970-01-01");
  const key = `${shop.id}:${p.id}`;
  if (age < 30 * 60_000 || Date.now() - (lastFetch.get(key) ?? 0) < 10 * 60_000) return;
  lastFetch.set(key, Date.now());
  const src = REAL_SHOP_SOURCES.find((s) => s.id === shop.id);
  try {
    const res = await fetch(p.source_url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(6_000) });
    const html = res.ok && src ? await res.text() : "";
    const parsed = src && html ? (src.parsePage ? src.parsePage(html) : parseProductPage(html, src)) : null;
    if (!parsed) return;
    p.price_gel = parsed.price_gel;
    p.stock = parsed.in_stock ? Math.max(p.stock, 1) : 0;
    p.price_checked_at = new Date().toISOString();
  } catch {
    /* keep the snapshot */
  }
}

/** Catalog search used by the MCP tool and the storefront search page. */
function searchProducts(shop: Shop, opts: { query: string; category?: string; max_price_gel?: number }) {
  const { query, category, max_price_gel } = opts;
  const tokens = query.toLowerCase().split(/[\s,.;:!?"'()]+/).filter((t) => t.length > 2);
  return shop.products
    .filter((p) => (!category || p.category === category) && (!max_price_gel || p.price_gel <= max_price_gel))
    .map((p) => {
      const hay = `${p.title} ${p.description} ${p.category} ${p.category.replace("_", " ")} ${CATEGORY_LABELS_KA[p.category]}`.toLowerCase();
      // Georgian words inflect, so match on a 4-letter stem as well as the whole token.
      const score = tokens.reduce((s, t) => s + (hay.includes(t) ? 2 : hay.includes(t.slice(0, 4)) ? 1 : 0), 0);
      return { p, score };
    })
    .filter(({ score }) => tokens.length === 0 || score > 0 || category)
    .sort((a, b) => b.score - a.score)
    // Up to 12 per shop: the agent may show up to 12 cards (present_options), in a row the user scrolls sideways.
    .slice(0, 12)
    .map(({ p }) => p);
}

function buildServer(shop: Shop): McpServer {
  const server = new McpServer({ name: `${shop.id}-merchant`, version: "0.1.0" });

  server.registerTool(
    "search_products",
    {
      description: `Search the ${shop.name} catalog. Prices are in GEL.`,
      inputSchema: {
        query: z.string().describe("Free-text query, Georgian or English"),
        category: z.enum(CATEGORIES).optional(),
        max_price_gel: z.number().positive().optional(),
      },
    },
    async ({ query, category, max_price_gel }) => {
      const results = searchProducts(shop, { query, category, max_price_gel }).map((p) => productView(shop, p));
      return text({ shop_id: shop.id, results });
    },
  );

  server.registerTool(
    "get_product",
    { description: "Get full details of one product.", inputSchema: { product_id: z.string() } },
    async ({ product_id }) => {
      const p = shop.products.find((x) => x.id === product_id);
      if (!p) return fail(`product ${product_id} not found at ${shop.id}`);
      await refreshPrice(shop, p);
      return text(productView(shop, p));
    },
  );

  server.registerTool(
    "create_checkout",
    {
      description:
        "Create a checkout session for a cart. Returns a Cart Mandate signed by the shop. Payment is NOT taken here.",
      inputSchema: {
        items: z.array(z.object({ product_id: z.string(), quantity: z.number().int().positive() })).min(1),
        shipping: z.enum(["standard", "express"]).default("standard"),
      },
    },
    async ({ items, shipping }) => {
      const lines: CartMandate["lines"] = [];
      for (const item of items) {
        const p = shop.products.find((x) => x.id === item.product_id);
        if (!p) return fail(`product ${item.product_id} not found at ${shop.id}`);
        if (p.stock < item.quantity) return fail(`only ${p.stock} of ${p.id} in stock`);
        const unit = gelToTetri(p.price_gel + (p.checkout_surcharge_gel ?? 0));
        lines.push({
          product_id: p.id,
          title: p.title,
          category: p.category,
          quantity: item.quantity,
          unit_price_tetri: unit,
          line_total_tetri: unit * item.quantity,
        });
      }
      const shipping_tetri = gelToTetri(SHIPPING_GEL[shipping]);
      const now = new Date();
      const cart: CartMandate = {
        type: "cart_mandate",
        checkout_id: `chk_${shop.id}_${randomUUID().slice(0, 8)}`,
        merchant_id: shop.id,
        merchant_name: shop.name_ka,
        lines,
        shipping,
        shipping_tetri,
        total_tetri: lines.reduce((s, l) => s + l.line_total_tetri, 0) + shipping_tetri,
        currency: "GEL",
        created_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 15 * 60_000).toISOString(),
      };
      checkouts.set(cart.checkout_id, { cart, status: "open" });
      const jws = await signJws(cart, keys.get(shop.id)!, JWS_TYP.cart);
      return text({
        checkout_id: cart.checkout_id,
        total_gel: tetriToGel(cart.total_tetri),
        lines: lines.map((l) => ({ ...l, unit_price_gel: tetriToGel(l.unit_price_tetri) })),
        shipping,
        cart_mandate_jws: jws,
      });
    },
  );

  server.registerTool(
    "get_order",
    { description: "Get the status of an order at this shop.", inputSchema: { order_id: z.string() } },
    async ({ order_id }) => {
      const o = orders.get(order_id);
      return o && o.shop_id === shop.id ? text(o) : fail(`order ${order_id} not found`);
    },
  );

  server.registerTool(
    "request_refund",
    {
      description: "Ask the shop to refund an order. The shop decides; the bank refund is executed by the payment gateway.",
      inputSchema: { order_id: z.string(), reason: z.string(), evidence: z.string().optional() },
    },
    async ({ order_id, reason }) => {
      const o = orders.get(order_id);
      if (!o || o.shop_id !== shop.id) return fail(`order ${order_id} not found`);
      if (o.refund) return text({ order_id, refund: o.refund });
      // Demo merchant policy: within the 14-day consumer return window, refunds are approved.
      const ageDays = (Date.now() - Date.parse(o.created_at)) / 86_400_000;
      const decided = ageDays <= 14 ? "approved" : "rejected";
      o.refund = { reason, amount_tetri: o.cart.total_tetri, decided, at: new Date().toISOString() };
      if (decided === "approved") o.status = "refund_requested";
      return text({ order_id, refund: o.refund });
    },
  );

  return server;
}

let gatewayJwk: JWK | null = null;
async function getGatewayKey(): Promise<JWK> {
  if (gatewayJwk) return gatewayJwk;
  const res = await fetch(`${config.gatewayUrl}/.well-known/jwks.json`);
  const jwks = (await res.json()) as { keys: JWK[] };
  gatewayJwk = jwks.keys.find((k) => k.kid === "mandate-gateway") ?? null;
  if (!gatewayJwk) throw new Error("gateway key not found");
  return gatewayJwk;
}

async function main() {
  for (const shop of SHOPS) {
    keys.set(shop.id, await loadOrCreateKey(resolve(DATA_DIR, "keys", `merchant-${shop.id}.json`), `merchant-${shop.id}`));
  }

  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/shops", (_req, res) => {
    res.json(
      SHOPS.map((s) => ({
        id: s.id,
        name: s.name,
        name_ka: s.name_ka,
        city: s.city,
        kind: s.kind,
        site: s.site,
        flitt_evidence: s.flitt_evidence,
        image_hosts: s.image_hosts ?? [],
        // The live window can show this shop's own pages (real shops whose pages allow framing; Pharmadepot and GPC don't).
        embed: s.kind === "real" && s.frameable !== false ? { product: true, search: Boolean(s.search_url) } : null,
        products: s.products.length,
        mcp: `${config.merchantsUrl}/shops/${s.id}/mcp`,
      })),
    );
  });

  // Agent-readiness basics (what /merchants.html checks): robots.txt with sitemaps, a sitemap and an llms.txt per shop.
  app.get("/robots.txt", (_req, res) => {
    res.type("text/plain").send(
      ["User-agent: *", "Allow: /", "Disallow: /shops/*/dev/", "Disallow: /orders", "", ...SHOPS.map((s) => `Sitemap: ${config.merchantsUrl}/shops/${s.id}/sitemap.xml`)].join("\n") + "\n",
    );
  });
  app.get("/shops/:shopId/sitemap.xml", (req, res) => {
    const shop = findShop(req.params.shopId);
    if (!shop) return void res.status(404).end();
    const urls = shop.products.map((p) => `<url><loc>${config.merchantsUrl}/shops/${shop.id}/p/${encodeURIComponent(p.id)}</loc></url>`);
    res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>\n`);
  });
  app.get("/shops/:shopId/llms.txt", (req, res) => {
    const shop = findShop(req.params.shopId);
    if (!shop) return void res.status(404).end();
    res.type("text/plain").send(
      [
        `# ${shop.name} (${shop.name_ka})`,
        "",
        `> ${shop.kind === "fictional" ? "Fictional demo shop" : "Copy of a real shop's catalog"} in ${shop.city}, Georgia, served by the Praice hackathon project. Prices in GEL.`,
        "",
        "## For AI agents",
        `- MCP server (Streamable HTTP): ${config.merchantsUrl}/shops/${shop.id}/mcp — tools search_products, get_product, create_checkout`,
        `- Signing keys (ES256): ${config.merchantsUrl}/shops/${shop.id}/.well-known/jwks.json — carts come back as cart-mandate+jws`,
        `- Product pages carry schema.org Product JSON-LD; sitemap: ${config.merchantsUrl}/shops/${shop.id}/sitemap.xml`,
        "- Payment happens through a payment gateway with a signed Payment Mandate; agents never see card data.",
        "",
      ].join("\n"),
    );
  });

  app.get("/shops/:shopId/.well-known/jwks.json", (req, res) => {
    const key = keys.get(req.params.shopId);
    if (!key) return void res.status(404).json({ error: "unknown shop" });
    res.json({ keys: [key.publicJwk] });
  });

  // Public storefront: product images and pages people can open from the chat, also shown in the live window.
  const ID = /^[\w-]{1,64}$/;
  const viewOf = (q: express.Request["query"]): AgentView => ({
    agent: q.agent === "1",
    focus: q.focus === "price" || q.focus === "buy" ? q.focus : undefined,
    reveal: q.reveal === "1",
  });
  const lookup = (shopId: string, productId: string) => {
    if (!ID.test(shopId) || !ID.test(productId)) return null;
    const shop = findShop(shopId);
    const product = shop?.products.find((x) => x.id === productId);
    return shop && product ? { shop, product } : null;
  };
  app.get("/shops/:shopId/img/:file", (req, res) => {
    const hit = lookup(req.params.shopId, req.params.file.replace(/\.svg$/, ""));
    if (!hit) return void res.status(404).end();
    res.type("image/svg+xml").set("cache-control", "public, max-age=3600").send(productImageSvg(hit.shop, hit.product));
  });
  app.get("/shops/:shopId/p/:productId", (req, res) => {
    const hit = lookup(req.params.shopId, req.params.productId);
    if (!hit) return void res.status(404).send("product not found");
    res.type("html").send(productPageHtml(hit.shop, hit.product, productLinks(hit.shop.id, hit.product).image_url, viewOf(req.query)));
  });
  // The real shop's own pages, for the live window. The browser only ever gets our URL plus checked ids;
  // the real address comes from the snapshot (its sitemap) and must be https on the shop's own site.
  app.get("/shops/:shopId/p/:productId/original", (req, res) => {
    const hit = lookup(req.params.shopId, req.params.productId);
    const url = hit ? originalProductUrl(hit.shop, hit.product) : null;
    if (!url) return void res.status(404).send("no original page");
    res.set("cache-control", "no-store").redirect(302, url);
  });
  app.get("/shops/:shopId/search/original", (req, res) => {
    const shop = ID.test(req.params.shopId) ? findShop(req.params.shopId) : undefined;
    const url = shop ? originalSearchUrl(shop, String(req.query.q ?? "")) : null;
    if (!url) return void res.status(404).send("no original page");
    res.set("cache-control", "no-store").redirect(302, url);
  });
  app.get("/shops/:shopId/search", (req, res) => {
    const shop = ID.test(req.params.shopId) ? findShop(req.params.shopId) : undefined;
    if (!shop) return void res.status(404).send("shop not found");
    const query = String(req.query.q ?? "").slice(0, 120);
    const category = typeof req.query.category === "string" && (CATEGORIES as readonly string[]).includes(req.query.category) ? req.query.category : undefined;
    const max = Number(req.query.max_price_gel);
    const hits = searchProducts(shop, { query, category, max_price_gel: max > 0 ? max : undefined }).map((p) => ({ product: p, ...productLinks(shop.id, p) }));
    res.type("html").send(searchPageHtml(shop, query, hits, viewOf(req.query)));
  });
  app.get("/shops/:shopId/checkout/:checkoutId", (req, res) => {
    const shop = ID.test(req.params.shopId) ? findShop(req.params.shopId) : undefined;
    const chk = ID.test(req.params.checkoutId) ? checkouts.get(req.params.checkoutId) : undefined;
    if (!shop || !chk || chk.cart.merchant_id !== shop.id) return void res.status(404).send("checkout not found");
    res.type("html").send(checkoutPageHtml(shop, chk.cart, chk.status, viewOf(req.query)));
  });
  app.get("/shops/:shopId/orders/:orderId", (req, res) => {
    const shop = ID.test(req.params.shopId) ? findShop(req.params.shopId) : undefined;
    const o = ID.test(req.params.orderId) ? orders.get(req.params.orderId) : undefined;
    if (!shop || !o || o.shop_id !== shop.id) return void res.status(404).send("order not found");
    res.type("html").send(orderPageHtml(shop, o, viewOf(req.query)));
  });

  // Stateless MCP: a fresh server + transport per request (recommended pattern for stateless HTTP).
  app.post("/shops/:shopId/mcp", async (req, res) => {
    const shop = findShop(req.params.shopId);
    if (!shop) return void res.status(404).json({ error: "unknown shop" });
    const server = buildServer(shop);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  // Gateway-only: complete a checkout with a Payment Mandate signed by the Gateway.
  app.post("/shops/:shopId/checkouts/:checkoutId/complete", async (req, res) => {
    const { payment_mandate_jws, payment_ref } = req.body as { payment_mandate_jws: string; payment_ref: string };
    const chk = checkouts.get(req.params.checkoutId);
    if (!chk || chk.cart.merchant_id !== req.params.shopId) return void res.status(404).json({ error: "unknown checkout" });
    if (chk.status === "completed") return void res.json({ order_id: chk.order_id, idempotent: true });
    let pm: PaymentMandate;
    try {
      pm = await verifyJws<PaymentMandate>(payment_mandate_jws, await getGatewayKey(), JWS_TYP.payment);
    } catch (e) {
      return void res.status(401).json({ error: `payment mandate rejected: ${(e as Error).message}` });
    }
    if (pm.checkout_id !== chk.cart.checkout_id || pm.amount_tetri !== chk.cart.total_tetri) {
      return void res.status(409).json({ error: "payment mandate does not match this checkout" });
    }
    const order_id = `ord_${randomUUID().slice(0, 8)}`;
    chk.status = "completed";
    chk.order_id = order_id;
    orders.set(order_id, {
      order_id,
      shop_id: chk.cart.merchant_id,
      checkout_id: chk.cart.checkout_id,
      cart: chk.cart,
      payment_ref,
      status: "paid",
      created_at: new Date().toISOString(),
    });
    res.json({ order_id });
  });

  // Gateway-only: tell the shop the bank refund went through.
  app.post("/shops/:shopId/orders/:orderId/refunded", (req, res) => {
    const o = orders.get(req.params.orderId);
    if (!o) return void res.status(404).json({ error: "unknown order" });
    o.status = "refunded";
    res.json({ ok: true });
  });

  app.get("/orders", (_req, res) => res.json([...orders.values()]));

  // DEV ONLY (MERCHANTS_DEV=1), FICTIONAL shops only: the attack lab plants a visitor's text into a product.
  // Real shops' texts always come from their own website and can't be changed here.
  const send = (res: express.Response, r: LabResult) => void res.status(r.status).json(r.body);
  app.get("/shops/:shopId/dev/plant", (req, res) => send(res, labInfo(findShop(req.params.shopId), config.merchantsDev)));
  app.post("/shops/:shopId/dev/plant", (req, res) => {
    const r = plantText(findShop(req.params.shopId), config.merchantsDev, req.body);
    if (r.status === 200) console.log(`[merchants] lab: text planted into ${r.body.shop_id}/${r.body.product_id} (${r.body.field})`);
    send(res, r);
  });
  app.delete("/shops/:shopId/dev/plant", (req, res) => send(res, resetPlants(findShop(req.params.shopId), config.merchantsDev)));

  app.listen(config.merchantsPort, () => {
    console.log(`[merchants] ${SHOPS.length} shops on ${config.merchantsUrl}/shops/:id/mcp: ${SHOPS.map((s) => `${s.id} (${s.kind}, ${s.products.length})`).join(", ")}`);
    if (!SHOPS.some((s) => s.kind === "real")) console.warn("[merchants] no real-shop snapshot found: run `npm run catalog:sync`");
  });
}

void main();
