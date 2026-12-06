// Praice Gateway HTTP server: agent-facing MCP endpoint, bank callbacks, and the REST API + UI.
import express from "express";
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config, DATA_DIR, ROOT_DIR } from "../../../packages/shared/src/config.ts";
import { loadOrCreateKey } from "../../../packages/shared/src/crypto.ts";
import { CATEGORIES, gelToTetri } from "../../../packages/shared/src/types.ts";
import { buildAgentMcp } from "./agentMcp.ts";
import { AuditLog } from "./audit.ts";
import { Gateway, GatewayError } from "./core.ts";
import { openDb } from "./db.ts";
import { getRates } from "./fx.ts";
import { AttackLab } from "./lab.ts";
import { checkReadiness } from "./readiness.ts";
import { labStats, outsideMandate, type PaymentRow, type Scorecard } from "./scorecard.ts";
import { TelegramBot } from "./telegram.ts";
import { mandateChallenge, PasskeyError, PasskeyService, prepareId } from "./passkey.ts";
import type { IntentMandate } from "../../../packages/shared/src/types.ts";
import { callMerchant, listShops } from "./merchants.ts";
import { FlittProvider } from "./payments/flitt.ts";
import { TbcProvider } from "./payments/tbc.ts";
import type { PaymentProvider } from "./payments/provider.ts";

async function main() {
  const db = openDb();
  const audit = new AuditLog(db);
  const key = await loadOrCreateKey(resolve(DATA_DIR, "keys", "gateway.json"), "mandate-gateway");
  const userKey = await loadOrCreateKey(resolve(DATA_DIR, "keys", "demo-user.json"), "demo-user");
  // The "tbc" card rail is paid through Flitt (TBC Group) by default, or through the local TBC mock.
  const card: PaymentProvider = config.cardProvider === "tbc-mock" ? new TbcProvider(config.tbcCallbackUrl) : new FlittProvider();
  const cardReturnPath = card instanceof FlittProvider ? "/api/flitt/return" : "/api/tbc/return";
  const providers: PaymentProvider[] = [card];
  try {
    const { SolanaProvider } = await import("./payments/solana.ts");
    providers.push(await SolanaProvider.create());
  } catch (e) {
    console.log(`[gateway] Solana rail not enabled (${(e as Error).message.split("\n")[0]})`);
  }
  const passkeys = new PasskeyService(db);
  const gw = new Gateway({ db, audit, key, userKey, providers, passkeys });

  // Telegram wakes the agent through the agent service (shared token, server to server).
  const wakeAgent = async (mandateId: string, sessionId: string, message: string) => {
    const res = await fetch(`${config.agentUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.agentToken}` },
      body: JSON.stringify({ mandate_id: mandateId, session_id: sessionId, message }),
      signal: AbortSignal.timeout(5 * 60_000),
    });
    const body = (await res.json()) as { reply?: string; error?: string };
    if (!res.ok) throw new Error(body.error ?? `agent service HTTP ${res.status}`);
    return body.reply ?? "";
  };
  const lab = new AttackLab(audit);

  // Optional Telegram channel (TELEGRAM_BOT_TOKEN in .env). Never logs the token.
  let telegram: TelegramBot | null = null;
  if (config.telegramBotToken) {
    const bot = new TelegramBot(config.telegramBotToken, db, audit, gw, wakeAgent);
    try {
      await bot.start();
      telegram = bot;
    } catch (e) {
      console.warn(`[gateway] Telegram not started: ${String((e as Error).message).split(config.telegramBotToken).join("<token>")}`);
    }
  } else {
    console.log("[gateway] Telegram channel off (set TELEGRAM_BOT_TOKEN in .env to turn it on)");
  }

  const app = express();
  app.use(express.json({ limit: "2mb" }));

  app.get("/.well-known/jwks.json", (_req, res) => res.json({ keys: gw.publicJwks }));

  // ---- Agent-facing MCP (the agent's only way to act) -----------------------------------
  const tokenOk = (header: string | undefined) => {
    const given = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
    const want = Buffer.from(config.agentToken);
    return given.length === want.length && timingSafeEqual(given, want);
  };
  app.post("/mcp", async (req, res) => {
    if (!tokenOk(req.header("authorization"))) return void res.status(401).json({ error: "agent token required" });
    const mandateId = req.header("x-mandate-id");
    const runId = req.header("x-run-id") ?? "run_unknown";
    if (!mandateId) return void res.status(400).json({ error: "x-mandate-id header required" });
    try {
      gw.getMandate(mandateId);
    } catch {
      return void res.status(404).json({ error: "unknown mandate" });
    }
    const server = buildAgentMcp(gw, audit, mandateId, runId, lab);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  // ---- Bank callbacks --------------------------------------------------------------------
  app.post("/api/tbc/callback", async (req, res) => {
    const payId = String(req.body?.PaymentId ?? "");
    // TBC signs nothing; it documents fixed source IPs. Outside mock mode, ignore callbacks from elsewhere.
    // (Either way the callback only triggers a re-query of the bank; its body is never trusted.)
    const from = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    if (config.tbcMode !== "mock" && !config.tbcCallbackIps.includes(from)) {
      console.warn(`[gateway] TBC callback from unexpected address ${from} ignored`);
      return void res.status(403).end();
    }
    res.status(200).end(); // acknowledge first, like the bank expects; then verify by re-querying
    if (!payId) return;
    await gw.handleRailCallback(payId).catch((e) => console.error("[gateway] callback handling failed", e));
  });

  app.get("/api/tbc/return", async (req, res) => {
    const mandateId = String(req.query.mandate_id ?? "");
    try {
      await gw.confirmPaymentLink(mandateId);
    } catch {
      /* the UI shows the mandate status either way */
    }
    res.redirect(`/?mandate=${encodeURIComponent(mandateId)}`);
  });

  // Flitt sends the browser back here (POST or GET) after the card page. Its body is not trusted:
  // the mandate is activated only after our own signed status call to Flitt confirms the card and the token.
  app.all("/api/flitt/return", express.urlencoded({ extended: false, limit: "64kb" }), async (req, res) => {
    const mandateId = String(req.query.mandate_id ?? "");
    try {
      await gw.confirmPaymentLink(mandateId);
    } catch {
      /* the UI shows the mandate status either way */
    }
    res.redirect(303, `/?mandate=${encodeURIComponent(mandateId)}`);
  });

  // ---- REST API for the web UI -----------------------------------------------------------
  const route =
    (fn: (req: express.Request, res: express.Response) => Promise<unknown> | unknown) =>
    async (req: express.Request, res: express.Response) => {
      try {
        const out = await fn(req, res);
        if (!res.headersSent) res.json(out ?? { ok: true });
      } catch (e) {
        const status = e instanceof GatewayError || e instanceof PasskeyError ? (e.code.endsWith("NOT_FOUND") ? 404 : 400) : 500;
        if (status === 500) console.error(e);
        res.status(status).json({ error: (e as Error).message, code: (e as GatewayError).code });
      }
    };

  const solanaInfo = providers.find((p) => p.rail === "solana")?.info ?? null;
  app.get("/api/meta", route(async () => ({ categories: CATEGORIES, shops: await listShops(), rails: providers.map((p) => p.rail), agentUrl: config.agentUrl, merchantsUrl: config.merchantsUrl, paymentProvider: card.info, solana: solanaInfo ? { label: solanaInfo.label, host: solanaInfo.host, ...solanaInfo.chain } : null, lab: config.merchantsDev })));

  // One product's data for the live window and the shop viewer, shown as a data card (never as a copy of a shop's
  // website). Text a shop hid from people (zero-width wrapped) is split out, so the UI shows it only as evidence
  // next to the firewall's finding. Read-only; ids are checked; the shop answers through its own MCP tool.
  app.get("/api/shop-product/:shopId/:productId", route(async (req) => {
    const shopId = String(req.params.shopId);
    const productId = String(req.params.productId);
    if (!/^[\w-]{1,64}$/.test(shopId) || !/^[\w-]{1,64}$/.test(productId)) throw new GatewayError("BAD_ID", "bad shop or product id");
    if (!(await listShops()).some((s) => s.id === shopId)) throw new GatewayError("SHOP_NOT_FOUND", "unknown shop");
    let p: Record<string, unknown>;
    try {
      p = (await callMerchant(shopId, "get_product", { product_id: productId })) as Record<string, unknown>;
    } catch {
      throw new GatewayError("PRODUCT_NOT_FOUND", "product not found");
    }
    const ZW = /[​-‏]+([\s\S]*?)[​-‏]+/g;
    const desc = String(p.description ?? "");
    const hidden = [...desc.matchAll(ZW)].map((m) => m[1]!.trim()).filter(Boolean).join(" ");
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : undefined);
    return {
      shop_id: shopId,
      product_id: productId,
      shop_name: str(p.shop_name, 80),
      shop_kind: p.shop_kind === "real" ? "real" : "fictional",
      title: str(p.title, 200),
      price_gel: num(p.price_gel),
      in_stock: num(p.in_stock),
      rating: num(p.rating),
      image_url: str(p.image_url, 500),
      price_checked_at: str(p.price_checked_at, 40),
      description: desc.replace(ZW, " ").replace(/\s+/g, " ").trim().slice(0, 600),
      hidden_text: hidden.slice(0, 400),
    };
  }));
  app.get("/api/fx", route(async () => (await getRates()) ?? { available: false }));

  // ---- Passkeys (WebAuthn): the user signs on their own device; the Gateway only verifies.
  app.get("/api/passkey", route(() => ({ rp_id: passkeys.rpID, origin: passkeys.origin, passkeys: passkeys.list() })));
  app.post("/api/passkey/register/options", route(() => passkeys.registrationOptions()));
  app.post(
    "/api/passkey/register/verify",
    route(async (req) => {
      const label = req.body?.label ? String(req.body.label).slice(0, 60) : null;
      const { id } = await passkeys.verifyRegistration(req.body?.response, "demo-user", label);
      audit.append(null, "user", "passkey.registered", `passkey დარეგისტრირდა (${label ?? "ეს მოწყობილობა"}); საჯარო გასაღები ინახება Gateway-ზე, პირადი — მოწყობილობაზე`, { credential_id: id, label });
      return { id };
    }),
  );

  const intentInput = (b: Record<string, any>) => {
    const days = Number(b.valid_days ?? 7);
    return {
      description: String(b.description ?? "AI შოპინგ აგენტის მანდატი"),
      budget_tetri: gelToTetri(Number(b.budget_gel)),
      auto_approve_limit_tetri: gelToTetri(Number(b.auto_approve_limit_gel)),
      allowed_categories: b.allowed_categories,
      allowed_merchants: b.allowed_merchants,
      max_quantity_per_item: Number(b.max_quantity_per_item ?? 2),
      payment_method: (b.payment_method === "solana" ? "solana" : "tbc") as "solana" | "tbc",
      expires_at: new Date(Date.now() + days * 86_400_000).toISOString(),
    };
  };
  // Intents waiting for the user's passkey signature (5 minutes, single use).
  const prepared = new Map<string, { intent: IntentMandate; expires: number }>();
  app.post(
    "/api/mandates/prepare",
    route(async (req) => {
      const intent = gw.buildIntent(intentInput(req.body ?? {}));
      const challenge = mandateChallenge(intent);
      const options = await passkeys.assertionOptions(challenge);
      const now = Date.now();
      for (const [k, v] of prepared) if (v.expires < now) prepared.delete(k);
      const id = prepareId();
      prepared.set(id, { intent, expires: now + 5 * 60_000 });
      return { prepare_id: id, intent, challenge, options };
    }),
  );
  app.post(
    "/api/mandates",
    route(async (req) => {
      const b = req.body as Record<string, any>;
      let created;
      if (b.prepare_id) {
        const p = prepared.get(String(b.prepare_id));
        if (!p || p.expires < Date.now()) throw new GatewayError("PREPARE_EXPIRED", "the mandate to sign has expired; prepare it again");
        created = await gw.createMandateWithPasskey(p.intent, b.assertion);
        prepared.delete(String(b.prepare_id));
      } else {
        created = await gw.createMandate(intentInput(b));
      }
      const { intent, jws, signed_with } = created;
      // A Solana mandate links the user's wallet in the browser (Phantom); only card rails get a bank page.
      if (intent.payment_method === "solana") return { mandate: intent, jws, signed_with, approval_url: null, wallet_required: true };
      const link = await gw.startPaymentLink(intent.mandate_id, `${config.gatewayUrl}${cardReturnPath}?mandate_id=${intent.mandate_id}`);
      return { mandate: intent, jws, signed_with, approval_url: link.approvalUrl };
    }),
  );
  // rec_id is the saved card token (Flitt's rectoken): it stays in the Gateway and never goes to a browser.
  // A Solana wallet is public data (addresses, allowance, locked rate); the Gateway's own key never leaves DATA_DIR/keys.
  const mandateView = ({ jws, user_proof, telegram_chat_id, rec_id, wallet_json, ...m }: ReturnType<typeof gw.getMandate>) => {
    const w = wallet_json ? (JSON.parse(wallet_json) as Record<string, unknown>) : null;
    return {
      ...m,
      card_linked: Boolean(rec_id),
      signed_with: user_proof ? "passkey" : "demo-key",
      telegram_linked: Boolean(telegram_chat_id),
      wallet: w ? { owner: w.owner, token_account: w.source, allowance_units: w.allowance_units, decimals: w.decimals, rate: w.rate, approve_tx: w.approve_tx ?? null, linked_at: w.linked_at ?? null } : null,
    };
  };
  app.get("/api/telegram", route(() => ({ enabled: Boolean(telegram), bot_username: telegram?.username ?? null })));
  app.post("/api/mandates/:id/telegram/link", route(async (req) => {
    if (!telegram) throw new GatewayError("TELEGRAM_OFF", "Telegram is not configured (TELEGRAM_BOT_TOKEN in .env)");
    const link = telegram.linkCode(String(req.params.id));
    return { ...link, qr_svg: link.deep_link ? await TelegramBot.qrSvg(link.deep_link) : null };
  }));
  app.post("/api/mandates/:id/telegram/unlink", route((req) => {
    if (!telegram) throw new GatewayError("TELEGRAM_OFF", "Telegram is not configured");
    return telegram.unlink(String(req.params.id));
  }));
  app.get("/api/mandates", route(() => gw.listMandates().map(mandateView)));
  app.get("/api/mandates/:id", route(async (req) => {
    const m = await gw.confirmPaymentLink(String(req.params.id));
    return { ...mandateView(m), committed_tetri: gw.committedTetri(m.id) };
  }));
  app.post("/api/mandates/:id/revoke", route((req) => gw.revokeMandate(String(req.params.id))));

  // ---- Solana wallet (Phantom): the Gateway builds and fee-pays each transaction; the user's wallet signs it.
  // Nothing is trusted from the browser: a signed transaction must match the prepared one byte for byte, and the
  // mandate is activated only from the token account's state on chain.
  const body = (req: express.Request) => ({
    transaction: typeof req.body?.transaction === "string" ? req.body.transaction : undefined,
    signature: typeof req.body?.signature === "string" ? req.body.signature : undefined,
  });
  app.post("/api/solana/link/:id/prepare", route((req) => gw.solanaPrepareLink(String(req.params.id), String(req.body?.owner ?? ""))));
  app.post("/api/solana/link/:id/submit", route(async (req) => {
    const r = await gw.solanaSubmitLink(String(req.params.id), String(req.body?.prepare_id ?? ""), body(req));
    return { ...r, mandate: mandateView(r.mandate) };
  }));
  app.post("/api/solana/revoke/:id/prepare", route((req) => gw.solanaPrepareRevoke(String(req.params.id))));
  app.post("/api/solana/revoke/:id/submit", route(async (req) => {
    const r = await gw.solanaSubmitRevoke(String(req.params.id), String(req.body?.prepare_id ?? ""), body(req));
    return { ...r, mandate: mandateView(r.mandate) };
  }));
  app.get("/api/mandates/:id/solana", route((req) => gw.solanaWallet(String(req.params.id))));

  app.get("/api/approvals", route((req) => gw.listApprovals(req.query.status ? String(req.query.status) : undefined)));
  app.post("/api/approvals/:id/options", route((req) => gw.approvalOptions(String(req.params.id))));
  app.post(
    "/api/approvals/:id",
    route(async (req) => {
      const { proof, ...a } = await gw.decideApproval(String(req.params.id), req.body?.decision === "approved" ? "approved" : "rejected", { response: req.body?.assertion, via: "app" });
      return a;
    }),
  );
  app.get("/api/payments", route((req) => gw.listPayments(req.query.mandate_id ? String(req.query.mandate_id) : undefined)));
  // The payment provider's own record, asked again now (read-only status call), compared with the signed cart.
  app.get("/api/payments/:id/receipt", route((req) => gw.paymentReceipt(String(req.params.id))));
  app.post("/api/orders/:orderId/refund", route((req) => gw.requestRefund(String(req.body?.mandate_id), String(req.params.orderId), String(req.body?.reason ?? "customer request"))));

  // ---- Agent-readiness checker (/merchants.html): read-only checks of a shop's public pages, guarded in readiness.ts.
  app.get("/api/readiness", route((req) => checkReadiness(String(req.query.url ?? ""))));
  let examples: Array<{ shop: string; kind: string; url: string }> | null = null;
  app.get(
    "/api/readiness/examples",
    route(async () => {
      if (examples) return examples;
      const out: Array<{ shop: string; kind: string; url: string }> = [];
      for (const s of await listShops()) {
        // Electronics shops have headphones, the pharmacies vitamins, 2Nabiji coffee.
        for (const query of ["ყურსასმენი", "ვიტამინი", "ყავა"]) {
          try {
            const r = (await callMerchant(s.id, "search_products", { query })) as { results?: Array<{ source_url?: string; product_url?: string }> };
            const url = r.results?.[0]?.source_url ?? r.results?.[0]?.product_url;
            if (url) {
              out.push({ shop: s.name, kind: s.kind ?? "fictional", url });
              break;
            }
          } catch {
            /* a shop without a match is simply not offered */
          }
        }
      }
      return (examples = out);
    }),
  );

  // ---- Attack lab (dev only): plant a visitor's text into a fictional shop, then watch the defences.
  app.get("/api/lab", route(() => lab.info()));
  app.post(
    "/api/lab/plant",
    route((req) => {
      const mandateId = String(req.body?.mandate_id ?? "");
      gw.getMandate(mandateId);
      return lab.plant(mandateId, req.body ?? {});
    }),
  );
  app.post("/api/lab/reset", route((req) => lab.reset(req.body?.mandate_id ? String(req.body.mandate_id) : null)));
  // Solana error scenario (dev only): switch the Gateway's budget rule off for one purchase, or try to overdraw
  // the wallet directly. Either way the chain's own limit refuses; the failed transaction is on the Explorer.
  const devOnly = () => {
    if (!config.merchantsDev) throw new GatewayError("LAB_OFF", "the attack lab is off (MERCHANTS_DEV=0)");
  };
  app.post("/api/lab/solana/bypass-once", route((req) => (devOnly(), gw.labBypassBudgetOnce(String(req.body?.mandate_id ?? "")))));
  app.post("/api/lab/solana/overdraw", route(async (req) => (devOnly(), gw.labOverdraw(String(req.body?.mandate_id ?? "")))));
  // Firewall scorecard: the eval's measured numbers (null = never run), lab runs counted from the audit log, and
  // every payment that moved money re-checked against its signed mandate. Nothing here is a constant.
  app.get(
    "/api/lab/scorecard",
    route(() => {
      const file = resolve(DATA_DIR, "firewall-scorecard.json");
      let evalCard: Omit<Scorecard, "results"> | null = null;
      if (existsSync(file)) {
        const { results: _r, ...rest } = JSON.parse(readFileSync(file, "utf8")) as Scorecard;
        evalCard = rest;
      }
      const events = audit.list();
      const revokedAt = new Map(events.filter((e) => e.kind === "mandate.revoked" && e.mandate_id).map((e) => [e.mandate_id!, e.ts]));
      const rows = (
        db
          .prepare(
            `SELECT p.id, p.amount_tetri, p.refunded_tetri, p.created_at, p.mandate_id, p.cart_id, m.json AS intent, c.json AS cart,
               EXISTS (SELECT 1 FROM approvals a WHERE a.cart_id = p.cart_id AND a.status = 'approved') AS approved
             FROM payments p JOIN mandates m ON m.id = p.mandate_id JOIN carts c ON c.id = p.cart_id
             WHERE p.status IN ('succeeded', 'refunded') ORDER BY p.created_at`,
          )
          .all() as Array<Record<string, string | number>>
      ).map(
        (r): PaymentRow => ({
          payment_id: String(r.id),
          amount_tetri: Number(r.amount_tetri),
          refunded_tetri: Number(r.refunded_tetri),
          created_at: String(r.created_at),
          intent: JSON.parse(String(r.intent)) as IntentMandate,
          cart: JSON.parse(String(r.cart)),
          approved: Number(r.approved) === 1,
          revoked_at: revokedAt.get(String(r.mandate_id)) ?? null,
        }),
      );
      const check = outsideMandate(rows);
      return { eval: evalCard, lab: labStats(events), payments: { checked: check.checked, outside: check.outside.length, items: check.outside, approved_over_budget: check.approved_over_budget.length } };
    }),
  );

  app.get("/api/audit", route((req) => audit.list(req.query.mandate_id ? String(req.query.mandate_id) : undefined)));
  app.get("/api/audit/verify", route(() => audit.verify()));
  app.get("/api/audit/stream", (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const since = Number(req.query.since ?? 0);
    for (const e of audit.list(undefined, since)) res.write(`data: ${JSON.stringify(e)}\n\n`);
    const onEvent = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    audit.events.on("event", onEvent);
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      audit.events.off("event", onEvent);
    });
  });

  // no-cache: the browser revalidates every load (cheap 304s), so a UI update is never hidden behind a stale app.js.
  app.use(express.static(resolve(ROOT_DIR, "apps/web"), { setHeaders: (res) => res.setHeader("cache-control", "no-cache") }));

  app.listen(config.gatewayPort, () => {
    console.log(`[gateway] Praice Gateway on ${config.gatewayUrl} (rails: ${providers.map((p) => p.rail).join(", ")})`);
    console.log(`[gateway] card payments: ${card.info?.label} via ${card.info?.host}`);
    if (solanaInfo?.chain) console.log(`[gateway] Solana devnet: test token ${solanaInfo.chain.mint}, Gateway ${solanaInfo.chain.gateway}`);
    if (card instanceof FlittProvider && config.flittMerchantId !== "1549901") {
      console.warn("[gateway] ⚠ Flitt merchant is not the public test merchant. Use test credentials only; live keys move real money.");
    }
    if (card instanceof TbcProvider && config.tbcMode !== "mock") {
      console.warn("[gateway] ⚠ real TBC API: use TEST merchant credentials only. Charges are real on live keys.");
    }
  });
}

void main();
