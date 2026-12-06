// Flitt adapter (flitt.com, TBC Group's online payments; docs.flitt.com). Behind the "tbc" card rail.
// Default: Flitt's public TEST merchant (1549901 / key "test") and its published test cards; no real money.
//   save the card once:  POST /api/checkout/url   verification=Y, required_rectoken=Y (1 ₾ held, then released)
//   charge it later:     POST /api/recurring       rectoken, server to server, no customer present
//   confirm / refund:    POST /api/status/order_id, POST /api/reverse/order_id
// Every request and response is signed: sha1(secret|values sorted by key name, empty ones left out).
// Flitt's callbacks can't reach localhost, so results are always confirmed with a status call.
import { createHash, timingSafeEqual } from "node:crypto";
import { config } from "../../../../packages/shared/src/config.ts";
import type { ChargeRequest, PaymentProvider, ProviderInfo, RailPayment, RailReceipt, RailStatus } from "./provider.ts";

type Params = Record<string, string | number | null | undefined>;

/** Flitt signature: sha1 of the secret and every non-empty value, ordered by key name, joined with "|". */
export function flittSignature(params: Params, secret: string): string {
  const values = Object.keys(params)
    .filter((k) => k !== "signature" && k !== "response_signature_string")
    .filter((k) => params[k] !== null && params[k] !== undefined && String(params[k]) !== "")
    .sort()
    .map((k) => String(params[k]));
  return createHash("sha1").update([secret, ...values].join("|"), "utf8").digest("hex");
}

export function flittSignatureValid(params: Params, secret: string): boolean {
  const given = Buffer.from(String(params.signature ?? ""));
  const want = Buffer.from(flittSignature(params, secret));
  return given.length === want.length && timingSafeEqual(given, want);
}

export interface FlittOrder {
  order_id: string;
  order_status: string; // created | processing | declined | approved | expired | reversed
  amount?: string | number;
  reversal_amount?: string | number;
  response_code?: string | number;
  response_description?: string;
  rectoken?: string;
  masked_card?: string;
  [k: string]: unknown;
}

export function mapFlittStatus(o: Pick<FlittOrder, "order_status" | "amount" | "reversal_amount">): RailStatus {
  const amount = Number(o.amount ?? 0);
  const reversed = Number(o.reversal_amount ?? 0);
  if (o.order_status === "reversed" || (amount > 0 && reversed >= amount)) return "refunded";
  if (reversed > 0) return "partially_refunded";
  switch (o.order_status) {
    case "approved":
      return "succeeded";
    case "declined":
    case "expired":
      return "declined";
    default:
      return "pending"; // created, processing
  }
}

const str = (v: unknown) => (v === null || v === undefined || String(v) === "" ? null : String(v).slice(0, 120));

/**
 * Flitt's own record of a payment, from its signed status answer. Only these fields are kept:
 * the rectoken, signature and payer details are never copied.
 */
export function flittReceipt(o: FlittOrder & Params, merchantId: string): RailReceipt {
  const amount = Number(o.amount);
  return {
    provider: "flitt",
    environment: merchantId === "1549901" ? "test" : "live",
    provider_order_id: String(o.order_id),
    provider_payment_id: str(o.payment_id),
    status: String(o.order_status ?? ""),
    amount_tetri: Number.isFinite(amount) && String(o.amount ?? "") !== "" ? amount : null,
    currency: str(o.currency),
    masked_card: str(o.masked_card),
    approval_code: str(o.approval_code),
    rrn: str(o.rrn),
    order_time: str(o.order_time),
    cart_hash_echo: str(o.merchant_data),
  };
}

export class FlittError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export class FlittProvider implements PaymentProvider {
  readonly rail = "tbc" as const;
  readonly info: ProviderInfo = {
    name: "flitt",
    label: config.flittMerchantId === "1549901" ? "TBC · Flitt test" : "TBC · Flitt",
    host: host(config.flittBaseUrl),
    chargePath: "/api/recurring",
    statusPath: "/api/status/order_id",
    refundPath: "/api/reverse/order_id",
    tokenName: "rectoken",
  };

  private async post(path: string, request: Params): Promise<FlittOrder & Params> {
    const body: Params = { version: "1.0.1", merchant_id: config.flittMerchantId, ...request };
    body.signature = flittSignature(body, config.flittSecretKey);
    const res = await fetch(`${config.flittBaseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ request: body }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new FlittError(String(res.status), `Flitt ${path} -> HTTP ${res.status}`);
    const out = ((await res.json()) as { response?: FlittOrder & Params }).response;
    if (!out) throw new FlittError("bad_response", `Flitt ${path}: empty response`);
    if (out.response_status !== "success") {
      throw new FlittError(String(out.error_code ?? "failure"), `Flitt ${path}: ${out.error_message ?? "failure"} (${out.error_code ?? "?"})`);
    }
    // Signed responses must verify; a mismatch means a wrong key or a tampered answer.
    if (out.signature && !flittSignatureValid(out, config.flittSecretKey)) {
      throw new FlittError("bad_signature", `Flitt ${path}: response signature does not match`);
    }
    return out;
  }

  private toRail(o: FlittOrder & Params): RailPayment {
    return {
      providerRef: o.order_id,
      status: mapFlittStatus(o),
      resultCode: o.response_code ? String(o.response_code) : null,
      refundedTetri: Number(o.reversal_amount ?? 0),
      receipt: flittReceipt(o, config.flittMerchantId),
    };
  }

  async startLink(mandateId: string, returnUrl: string) {
    const orderId = `link-${mandateId}-${Date.now().toString(36)}`;
    const out = await this.post("/api/checkout/url", {
      order_id: orderId,
      order_desc: "Praice: card link for the AI shopping agent",
      amount: 100, // tetri; verification holds 1 GEL and releases it
      currency: "GEL",
      verification: "Y",
      required_rectoken: "Y",
      response_url: returnUrl,
      lang: "ka",
    });
    const url = String(out.checkout_url ?? "");
    if (!url.startsWith("https://")) throw new FlittError("bad_response", "Flitt response has no checkout_url");
    return { linkRef: orderId, approvalUrl: url };
  }

  async checkLink(linkRef: string) {
    const o = await this.status(linkRef);
    const ok = (o.order_status === "approved" || o.order_status === "reversed") && Boolean(o.rectoken);
    return { ok, methodRef: o.rectoken || undefined, display: o.masked_card || undefined };
  }

  async charge(req: ChargeRequest): Promise<RailPayment> {
    const o = await this.post("/api/recurring", {
      order_id: req.paymentId,
      order_desc: req.description.slice(0, 1024),
      amount: req.amountTetri,
      currency: "GEL",
      rectoken: req.methodRef,
      merchant_data: req.memo, // the cart hash: ties the money movement to the signed cart
    });
    return this.toRail(o);
  }

  private status(orderId: string) {
    return this.post("/api/status/order_id", { order_id: orderId });
  }

  async getStatus(providerRef: string): Promise<RailPayment> {
    return this.toRail(await this.status(providerRef));
  }

  async refund(providerRef: string, amountTetri: number): Promise<RailPayment> {
    await this.post("/api/reverse/order_id", { order_id: providerRef, amount: amountTetri, currency: "GEL" });
    return this.getStatus(providerRef);
  }
}
