// MOCK of TBC Checkout (tPay) for local development. NOT the real bank.
// It copies the documented request/response shapes of https://developers.tbcbank.ge
// (access-token, payments, payments/{payId}, payments/{payId}/cancel, payments/execution,
// callback body {"PaymentId": ...}) so the Gateway adapter can be pointed at the real
// test environment later by changing TBC_BASE_URL and the credentials.
import express from "express";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { config, DATA_DIR } from "../../../packages/shared/src/config.ts";

type Status =
  | "Created" | "Processing" | "Succeeded" | "Failed" | "Expired"
  | "WaitingConfirm" | "Returned" | "PartialReturned";

interface Payment {
  payId: string;
  status: Status;
  currency: string;
  amount: number;
  returnedAmount: number;
  resultCode: string | null;
  recId: string | null;
  recurringCard: { recId: string; cardMask: string; expiryDate: string } | null;
  merchantPaymentId?: string;
  returnurl?: string;
  callbackUrl?: string;
  saveCard: boolean;
  initiator: "client" | "Merchant";
  description?: string;
  paymentMethod: number | null;
  createdAt: string;
}

/** Mock test cards. Behaviour is decided by the card the payer picks on the hosted page. */
const TEST_CARDS: Record<string, { mask: string; label: string; result: string }> = {
  "4111111111111111": { mask: "411111******1111", label: "Visa — ✅ ყოველთვის დადასტურდება", result: "approved" },
  "4000000000000002": { mask: "400000******0002", label: "Visa — ❌ არასაკმარისი თანხა", result: "decline_not_sufficient_funds" },
  "5555555555554444": { mask: "555555******4444", label: "Mastercard — ❌ ვადაგასული ბარათი", result: "decline_expired_card" },
};

const payments = new Map<string, Payment>();
// recId -> card. Saved to disk (published test card numbers only) so linked mandates survive a restart,
// like a real bank keeps a saved card.
const CARDS_FILE = resolve(DATA_DIR, "tbc-mock-cards.json");
const savedCards = new Map<string, { number: string; mask: string }>(
  (() => {
    try {
      return Object.entries(JSON.parse(readFileSync(CARDS_FILE, "utf8")) as Record<string, { number: string; mask: string }>);
    } catch {
      return [];
    }
  })(),
);
const persistCards = () => {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(CARDS_FILE, JSON.stringify(Object.fromEntries(savedCards), null, 2));
};
const tokens = new Set<string>();

const newId = (prefix: string) => `${prefix}-${randomBytes(6).toString("hex")}`;

function view(p: Payment) {
  return {
    payId: p.payId,
    status: p.status,
    currency: p.currency,
    amount: p.amount,
    confirmedAmount: 0,
    returnedAmount: p.returnedAmount,
    links: [
      { uri: `${config.tbcBaseUrl}/v1/tpay/payments/${p.payId}`, method: "GET", rel: "self" },
      { uri: `${config.tbcBaseUrl}/checkout/choose-payment-method/${p.payId}`, method: "REDIRECT", rel: "approval_url" },
    ],
    transactionId: p.status === "Succeeded" ? `trx-${p.payId.slice(-6)}` : null,
    recurringCard: p.recurringCard,
    recId: p.recId,
    paymentMethod: p.paymentMethod,
    preAuth: "false",
    initiator: p.initiator,
    resultCode: p.resultCode,
    httpStatusCode: 200,
    developerMessage: null,
    userMessage: null,
  };
}

async function sendCallback(p: Payment) {
  if (!p.callbackUrl) return;
  try {
    // The real bank sends only the payment id; the merchant must re-query status to verify.
    await fetch(p.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ PaymentId: p.payId }),
    });
  } catch (e) {
    console.warn(`[tbc-mock] callback to ${p.callbackUrl} failed: ${(e as Error).message}`);
  }
}

function problem(res: express.Response, status: number, title: string, detail: string) {
  res.status(status).type("application/problem+json").json({ type: "about:blank", title, status, detail });
}

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.header("apikey")) return problem(res, 401, "Invalid Api Key", "Please make sure api key is valid");
  const token = req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || !tokens.has(token)) return problem(res, 401, "Unauthorized", "access token is missing or expired");
  next();
}

app.post("/v1/tpay/access-token", (req, res) => {
  if (!req.header("apikey")) return problem(res, 401, "Invalid Api Key", "Please make sure api key is valid");
  const { client_id, client_secret } = req.body as Record<string, string>;
  if (!client_id || !client_secret) return problem(res, 400, "Bad Request", "client_id and client_secret are required");
  const token = randomBytes(24).toString("hex");
  tokens.add(token);
  res.json({ access_token: token, token_type: "Bearer", expires_in: 86400 });
});

app.post("/v1/tpay/payments", requireAuth, (req, res) => {
  const b = req.body as {
    amount: { currency: string; total: number };
    returnurl: string;
    callbackUrl?: string;
    saveCard?: boolean;
    merchantPaymentId?: string;
    description?: string;
  };
  if (!b.amount || typeof b.amount.total !== "number" || !b.returnurl) {
    return problem(res, 400, "Bad Request", "amount.total and returnurl are required");
  }
  const p: Payment = {
    payId: newId("tpay"),
    status: "Created",
    currency: b.amount.currency ?? "GEL",
    amount: b.amount.total,
    returnedAmount: 0,
    resultCode: null,
    recId: b.saveCard ? newId("rec") : null,
    recurringCard: null,
    merchantPaymentId: b.merchantPaymentId,
    returnurl: b.returnurl,
    callbackUrl: b.callbackUrl,
    saveCard: Boolean(b.saveCard),
    initiator: "client",
    description: b.description,
    paymentMethod: null,
    createdAt: new Date().toISOString(),
  };
  payments.set(p.payId, p);
  res.json(view(p));
});

app.get("/v1/tpay/payments/:payId", requireAuth, (req, res) => {
  const p = payments.get(String(req.params.payId));
  if (!p) return problem(res, 404, "Not Found", "payment not found");
  res.json(view(p));
});

app.post("/v1/tpay/payments/:payId/cancel", requireAuth, (req, res) => {
  const p = payments.get(String(req.params.payId));
  if (!p) return problem(res, 404, "Not Found", "payment not found");
  if (p.status !== "Succeeded" && p.status !== "PartialReturned") {
    return problem(res, 400, "Bad Request", `cannot cancel a payment in status ${p.status}`);
  }
  const amount = typeof req.body?.amount === "number" ? req.body.amount : p.amount - p.returnedAmount;
  if (amount <= 0 || amount > p.amount - p.returnedAmount + 1e-9) {
    return problem(res, 400, "Bad Request", "refund amount exceeds the refundable amount");
  }
  p.returnedAmount = Math.round((p.returnedAmount + amount) * 100) / 100;
  p.status = p.returnedAmount >= p.amount ? "Returned" : "PartialReturned";
  res.status(200).end();
  void sendCallback(p);
});

// Saved-card (recurring) charge: how an agent can pay without the user typing a card each time.
app.post("/v1/tpay/payments/execution", requireAuth, (req, res) => {
  const b = req.body as {
    recId: string;
    money: { amount: number; currency: string };
    merchantPaymentId?: string;
    initiator?: string;
    callbackUrl?: string; // mock extension: the real API uses the callback URL set in the merchant dashboard
  };
  const card = savedCards.get(b.recId);
  if (!card) return problem(res, 400, "Bad Request", "unknown recId");
  const p: Payment = {
    payId: newId("tpay"),
    status: "Processing",
    currency: b.money.currency,
    amount: b.money.amount,
    returnedAmount: 0,
    resultCode: null,
    recId: b.recId,
    recurringCard: { recId: b.recId, cardMask: card.mask, expiryDate: "1229" },
    merchantPaymentId: b.merchantPaymentId,
    callbackUrl: b.callbackUrl ?? process.env.TBC_MOCK_DEFAULT_CALLBACK,
    saveCard: false,
    initiator: b.initiator?.toLowerCase() === "merchant" ? "Merchant" : "client",
    paymentMethod: 11,
    createdAt: new Date().toISOString(),
  };
  payments.set(p.payId, p);
  res.json(view(p));
  // Settle asynchronously, then send the callback, like a real acquirer.
  setTimeout(() => {
    const result = TEST_CARDS[card.number]?.result ?? "approved";
    p.resultCode = result;
    p.status = result === "approved" ? "Succeeded" : "Failed";
    void sendCallback(p);
  }, 1200);
});

// Hosted payment page (stands in for tpay.tbcbank.ge/checkout/...). Clearly marked as a mock.
app.get("/checkout/choose-payment-method/:payId", (req, res) => {
  const p = payments.get(String(req.params.payId));
  if (!p) return void res.status(404).send("payment not found");
  const options = Object.entries(TEST_CARDS)
    .map(([num, c], i) => `<label class="card"><input type="radio" name="card" value="${num}" ${i === 0 ? "checked" : ""}/> <b>${c.mask}</b><br/><small>${c.label}</small></label>`)
    .join("");
  res.type("html").send(`<!doctype html><html lang="ka"><head><meta charset="utf-8"/><title>SANDBOX MOCK — გადახდა</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f6fa;margin:0;display:grid;place-items:center;min-height:100vh}
.box{background:#fff;border-radius:14px;padding:28px;width:min(380px,92vw);box-shadow:0 6px 30px #0001}
.warn{background:#fff4d6;border:1px solid #f0c040;border-radius:8px;padding:8px 10px;font-size:13px;margin-bottom:14px}
.card{display:block;border:1px solid #dde;border-radius:10px;padding:10px;margin:8px 0;cursor:pointer}
button{width:100%;padding:12px;border:0;border-radius:10px;background:#00a3e0;color:#fff;font-size:16px;cursor:pointer;margin-top:10px}</style></head>
<body><form class="box" method="post" action="/checkout/${p.payId}/pay">
<div class="warn">⚠️ SANDBOX MOCK — ეს არ არის ბანკის რეალური გვერდი. რეალური ბარათი არ გამოიყენოთ.</div>
<h2 style="margin:0 0 4px">${p.saveCard ? "ბარათის მიბმა" : "გადახდა"}</h2>
<div style="color:#667;margin-bottom:10px">${p.description ?? ""} · <b>${p.amount.toFixed(2)} ${p.currency}</b></div>
${options}
<button type="submit">${p.saveCard ? "ბარათის მიბმა" : "გადახდა"}</button></form></body></html>`);
});

app.post("/checkout/:payId/pay", (req, res) => {
  const p = payments.get(String(req.params.payId));
  if (!p) return void res.status(404).send("payment not found");
  const number = String((req.body as Record<string, string>).card ?? "");
  const card = TEST_CARDS[number];
  if (!card) return void res.status(400).send("unknown test card");
  const approved = card.result === "approved" || p.saveCard; // linking a card only checks it exists
  p.status = approved ? "Succeeded" : "Failed";
  p.resultCode = approved ? "approved" : card.result;
  p.paymentMethod = 5;
  if (p.saveCard && p.recId) {
    savedCards.set(p.recId, { number, mask: card.mask });
    persistCards();
    p.recurringCard = { recId: p.recId, cardMask: card.mask, expiryDate: "1229" };
  }
  void sendCallback(p);
  res.redirect(p.returnurl ?? "/");
});

app.listen(config.tbcMockPort, () => {
  console.log(`[tbc-mock] TBC Checkout MOCK on ${config.tbcBaseUrl} (not the real bank)`);
});
