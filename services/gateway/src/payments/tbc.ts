// TBC Checkout (tPay) adapter. Same code for the local mock and the bank's real API:
// only TBC_BASE_URL and the credentials change (see README "Real vs mock").
// Checked against developers.tbcbank.ge (Checkout API reference, 2026-12-05): paths, fields,
// status and resultCode values match. Production base URL: https://api.tbcbank.ge.
// Flow: save the user's card once (saveCard, zero amount) -> charge it later by recId
// (POST /v1/tpay/payments/execution) -> confirm by GET /v1/tpay/payments/{payId}.
import { config } from "../../../../packages/shared/src/config.ts";
import { gelToTetri, tetriToGel } from "../../../../packages/shared/src/types.ts";
import type { ChargeRequest, PaymentProvider, ProviderInfo, RailPayment, RailStatus } from "./provider.ts";

interface TpayPayment {
  payId: string;
  status: string;
  amount: number;
  returnedAmount?: number;
  resultCode?: string | null;
  recId?: string | null;
  recurringCard?: { recId: string; cardMask: string } | null;
}

export class TbcError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function mapStatus(p: TpayPayment): RailStatus {
  switch (p.status) {
    case "Succeeded":
      return "succeeded";
    case "Failed":
    case "Expired":
      return "declined";
    case "Returned":
      return "refunded";
    case "PartialReturned":
      return "partially_refunded";
    default:
      // Created, Processing, WaitingConfirm, CancelPaymentProcessing, PaymentCompletionProcessing
      return "pending";
  }
}

export class TbcProvider implements PaymentProvider {
  readonly rail = "tbc" as const;
  readonly info: ProviderInfo = {
    name: config.tbcMode === "mock" ? "tbc-mock" : "tbc",
    label: `TBC · ${config.tbcMode}`,
    host: (() => {
      try {
        return new URL(config.tbcBaseUrl).host;
      } catch {
        return config.tbcBaseUrl;
      }
    })(),
    chargePath: "/v1/tpay/payments/execution",
    statusPath: "/v1/tpay/payments/{payId}",
    refundPath: "/v1/tpay/payments/{payId}/cancel",
    tokenName: "recId",
  };
  private token: { value: string; expiresAt: number } | null = null;
  private callbackUrl: string | null;

  /** callbackUrl null: send none (the bank only accepts addresses registered in the merchant dashboard). */
  constructor(callbackUrl: string | null) {
    this.callbackUrl = callbackUrl;
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt - 60_000) return this.token.value;
    const res = await fetch(`${config.tbcBaseUrl}/v1/tpay/access-token`, {
      method: "POST",
      headers: { apikey: config.tbcApiKey, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: config.tbcClientId, client_secret: config.tbcClientSecret }),
    });
    if (!res.ok) throw new TbcError(res.status, `TBC access-token failed: ${await res.text()}`);
    const body = (await res.json()) as { access_token: string; expires_in: number | string };
    this.token = { value: body.access_token, expiresAt: Date.now() + Number(body.expires_in) * 1000 };
    return body.access_token;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${config.tbcBaseUrl}${path}`, {
      method,
      headers: {
        apikey: config.tbcApiKey,
        authorization: `Bearer ${await this.accessToken()}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new TbcError(res.status, `TBC ${method} ${path} -> ${res.status}: ${await res.text()}`);
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  private toRail(p: TpayPayment): RailPayment {
    return {
      providerRef: p.payId,
      status: mapStatus(p),
      resultCode: p.resultCode ?? null,
      refundedTetri: gelToTetri(p.returnedAmount ?? 0),
    };
  }

  async startLink(mandateId: string, returnUrl: string) {
    const p = await this.call<TpayPayment & { links: Array<{ rel: string; uri: string }> }>("POST", "/v1/tpay/payments", {
      amount: { currency: "GEL", total: 0, subTotal: 0, tax: 0, shipping: 0 },
      returnurl: returnUrl,
      ...(this.callbackUrl ? { callbackUrl: this.callbackUrl } : {}),
      saveCard: true,
      methods: [5], // card (PAN)
      merchantPaymentId: `link-${mandateId}`,
      description: "AI აგენტის მანდატი",
      language: "KA",
    });
    const approval = p.links.find((l) => l.rel === "approval_url");
    if (!approval) throw new TbcError(502, "TBC response has no approval_url");
    return { linkRef: p.payId, approvalUrl: approval.uri };
  }

  async checkLink(linkRef: string) {
    const p = await this.call<TpayPayment>("GET", `/v1/tpay/payments/${linkRef}`);
    const ok = p.status === "Succeeded" && Boolean(p.recurringCard?.recId);
    return { ok, methodRef: p.recurringCard?.recId, display: p.recurringCard?.cardMask };
  }

  async charge(req: ChargeRequest): Promise<RailPayment> {
    const p = await this.call<TpayPayment>("POST", "/v1/tpay/payments/execution", {
      recId: req.methodRef,
      money: { amount: tetriToGel(req.amountTetri), currency: "GEL" },
      initiator: "merchant",
      merchantPaymentId: req.paymentId,
      extra: req.memo.replace(/[^\x20-\x7e]/g, "").slice(0, 25), // docs: max 25, ASCII (ANS) only
      // Not in the bank's execution schema (the dashboard callback applies there); only the local mock reads it.
      ...(config.tbcMode === "mock" && this.callbackUrl ? { callbackUrl: this.callbackUrl } : {}),
    });
    return this.toRail(p);
  }

  async getStatus(providerRef: string): Promise<RailPayment> {
    return this.toRail(await this.call<TpayPayment>("GET", `/v1/tpay/payments/${providerRef}`));
  }

  async refund(providerRef: string, amountTetri: number): Promise<RailPayment> {
    await this.call("POST", `/v1/tpay/payments/${providerRef}/cancel`, { amount: tetriToGel(amountTetri) });
    return this.getStatus(providerRef);
  }
}
