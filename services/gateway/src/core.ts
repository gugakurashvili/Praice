// The Praice Gateway's control logic: mandates, carts, policy decisions, human approvals,
// payments, callbacks and refunds. It contains no agent code and no LLM in the money path.
import { randomUUID } from "node:crypto";
import type { JWK } from "jose";
import { hashObject, signJws, verifyJws, type SigningKey } from "../../../packages/shared/src/crypto.ts";
import {
  CartMandate,
  IntentMandate,
  JWS_TYP,
  formatGel,
  type PaymentMandate,
} from "../../../packages/shared/src/types.ts";
import type { AuditLog } from "./audit.ts";
import type { Db } from "./db.ts";
import { approvalChallenge, mandateChallenge, PasskeyError, type PasskeyProof, type PasskeyService } from "./passkey.ts";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { callMerchant, merchantKey, merchantRest } from "./merchants.ts";
import { evaluate, type PolicyResult } from "./policy.ts";
import type { PaymentProvider, RailPayment, RailReceipt, WalletLink } from "./payments/provider.ts";
import { SolanaProvider } from "./payments/solana.ts";
import { describeTokenError, explorerTx, formatUnits, lockRate, shortAddress, tetriToUnits, type LockedRate } from "./payments/solanaMath.ts";

export interface MandateRow {
  id: string;
  jws: string;
  intent: IntentMandate;
  status: "awaiting_payment_method" | "active" | "revoked";
  rec_id: string | null;
  card_mask: string | null;
  link_ref: string | null;
  user_proof: string | null; // JSON PasskeyProof when the user signed with a passkey
  telegram_chat_id: string | null;
  wallet_json: string | null; // Solana: the linked wallet (public keys, allowance, locked rate)
  created_at: string;
}

export type ApprovalChannel = "app" | "telegram";
export type IntentInput = Omit<IntentMandate, "type" | "mandate_id" | "issued_at" | "user_id"> & { user_id?: string };

export interface CartRow {
  id: string;
  mandate_id: string;
  run_id: string | null;
  merchant_id: string;
  jws: string;
  cart: CartMandate;
  cart_hash: string;
  status: string;
  decision: PolicyResult | null;
  justification: string | null;
}

/** What an on-chain charge must show: our test token, from the linked wallet, into the treasury, signed by the Gateway. */
export interface ChainExpectation {
  amount_units: string;
  decimals: number;
  mint: string;
  source: string;
  destination: string;
  authority: string;
}

/**
 * Does the provider's own record match the signed cart? Amount and the cart hash we sent with the charge.
 * On chain: the token amount at the mandate's locked rate, the memo, and every account of the transfer.
 */
export function receiptChecks(receipt: RailReceipt, cart: { total_tetri: number; cart_hash: string }, chain?: ChainExpectation | null) {
  if (receipt.chain && chain) {
    const c = receipt.chain;
    return {
      amount_matches: c.amount_units === chain.amount_units && c.decimals === chain.decimals,
      cart_hash_matches: c.memo === cart.cart_hash,
      mint_matches: c.mint === chain.mint,
      source_matches: c.source === chain.source,
      destination_matches: c.destination === chain.destination,
      authority_matches: c.authority === chain.authority,
    };
  }
  return {
    amount_matches: receipt.amount_tetri === cart.total_tetri,
    cart_hash_matches: receipt.cart_hash_echo === cart.cart_hash,
  };
}

/** Who speaks for a rail in the audit log. */
const railActor = (rail: string) => (rail === "solana" ? "solana" : "bank");

export interface PaymentRow {
  id: string;
  mandate_id: string;
  cart_id: string;
  rail: "tbc" | "solana";
  provider_ref: string | null;
  amount_tetri: number;
  refunded_tetri: number;
  status: "pending" | "succeeded" | "declined" | "refunded" | "error";
  result_code: string | null;
  explorer_url: string | null;
  payment_mandate_jws: string;
  order_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface PurchaseOutcome {
  status: "paid" | "denied" | "needs_approval" | "rejected" | "payment_declined" | "payment_pending" | "error";
  message: string;
  checkout_id: string;
  total_gel?: number;
  reasons?: PolicyResult["reasons"];
  approval_id?: string;
  payment_id?: string;
  order_id?: string;
  result_code?: string | null;
  explorer_url?: string | null;
}

export class GatewayError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const now = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Gateway {
  private db: Db;
  private audit: AuditLog;
  private key: SigningKey;
  private userKey: SigningKey;
  private providers: Map<string, PaymentProvider>;
  private paying = new Map<string, Promise<PurchaseOutcome>>();
  /** Dev lab only: mandates whose NEXT purchase skips the Gateway's budget check once (to show the chain's own lock). */
  private labBypass = new Set<string>();
  /** Passkey verification; when absent only the demo key can sign. */
  passkeys: PasskeyService | null;

  constructor(opts: { db: Db; audit: AuditLog; key: SigningKey; userKey: SigningKey; providers: PaymentProvider[]; passkeys?: PasskeyService }) {
    this.db = opts.db;
    this.audit = opts.audit;
    this.key = opts.key;
    this.userKey = opts.userKey;
    this.passkeys = opts.passkeys ?? null;
    this.providers = new Map(opts.providers.map((p) => [p.rail, p]));
  }

  get publicJwks(): JWK[] {
    return [this.key.publicJwk, this.userKey.publicJwk];
  }

  private provider(rail: string): PaymentProvider {
    const p = this.providers.get(rail);
    if (!p) throw new GatewayError("RAIL_UNAVAILABLE", `payment rail ${rail} is not configured`);
    return p;
  }

  /** The Solana rail, or a clear error when `npm run solana:setup` has not been run. */
  solana(): SolanaProvider {
    const p = this.providers.get("solana");
    if (!(p instanceof SolanaProvider)) throw new GatewayError("RAIL_UNAVAILABLE", "the Solana rail is off (run npm run solana:setup)");
    return p;
  }

  wallet(m: MandateRow): WalletLink | null {
    return m.wallet_json ? (JSON.parse(m.wallet_json) as WalletLink) : null;
  }

  /** What a charge of this payment must look like on chain (null for card rails or before a wallet is linked). */
  private chainExpectation(p: PaymentRow): ChainExpectation | null {
    if (p.rail !== "solana") return null;
    const w = this.wallet(this.getMandate(p.mandate_id));
    const info = this.providers.get("solana")?.info?.chain;
    if (!w || !info) return null;
    return { amount_units: tetriToUnits(p.amount_tetri, w.rate, w.decimals).toString(), decimals: w.decimals, mint: info.mint, source: w.source, destination: info.treasury, authority: info.gateway };
  }

  // ---------------------------------------------------------------- mandates
  /** The intent the user is about to sign (not stored yet). */
  buildIntent(input: IntentInput): IntentMandate {
    return IntentMandate.parse({
      ...input,
      type: "intent_mandate",
      mandate_id: `mnd_${randomUUID().slice(0, 8)}`,
      user_id: input.user_id ?? "demo-user",
      issued_at: now(),
    });
  }

  /**
   * Fallback signing: the "demo-user" key held by the server signs the intent. Used by scripts and
   * browsers without passkeys; the audit log and the UI say so.
   */
  async createMandate(input: IntentInput) {
    return this.storeMandate(this.buildIntent(input), null);
  }

  /** The user signed the intent on their own device: verify the passkey assertion over sha256(intent). */
  async createMandateWithPasskey(intent: IntentMandate, response: AuthenticationResponseJSON) {
    if (!this.passkeys) throw new GatewayError("PASSKEY_UNAVAILABLE", "passkeys are not enabled");
    const proof = await this.passkeys.verify(response, mandateChallenge(intent));
    return this.storeMandate(intent, proof);
  }

  private async storeMandate(intent: IntentMandate, proof: PasskeyProof | null) {
    // The JWS keeps the intent portable for other parties. The user's own signature is the passkey proof;
    // without one, the server-held demo key is the only signature (labelled as such).
    const jws = await signJws(intent, this.userKey, JWS_TYP.intent);
    this.db
      .prepare("INSERT INTO mandates (id, jws, json, status, user_proof, created_at) VALUES (?,?,?,?,?,?)")
      .run(intent.mandate_id, jws, JSON.stringify(intent), "awaiting_payment_method", proof ? JSON.stringify(proof) : null, now());
    const how = proof ? "passkey-ით, საკუთარ მოწყობილობაზე" : "დემო გასაღებით (passkey-ის გარეშე)";
    this.audit.append(intent.mandate_id, "user", "mandate.created", `მომხმარებელმა ხელი მოაწერა მანდატს ${how}: ბიუჯეტი ${formatGel(intent.budget_tetri)}, ავტო-დადასტურება ≤ ${formatGel(intent.auto_approve_limit_tetri)}`, {
      intent,
      jws,
      signed_with: proof ? "passkey" : "demo-key",
      ...(proof ? { credential_id: proof.credential_id, challenge: proof.challenge } : {}),
    });
    return { intent, jws, signed_with: proof ? "passkey" : "demo-key" };
  }

  /** Re-check a stored mandate's passkey proof against the intent as stored now. */
  async mandateProofValid(m: MandateRow): Promise<boolean> {
    if (!m.user_proof) return true;
    if (!this.passkeys) return false;
    try {
      const proof = JSON.parse(m.user_proof) as PasskeyProof;
      if (proof.challenge !== mandateChallenge(m.intent)) return false;
      await this.passkeys.verify(proof.response, proof.challenge, { replay: true });
      return true;
    } catch {
      return false;
    }
  }

  getMandate(id: string): MandateRow {
    const r = this.db.prepare("SELECT * FROM mandates WHERE id = ?").get(id) as any;
    if (!r) throw new GatewayError("MANDATE_NOT_FOUND", `mandate ${id} not found`);
    return { ...r, intent: JSON.parse(r.json) };
  }

  listMandates(): MandateRow[] {
    return (this.db.prepare("SELECT * FROM mandates ORDER BY created_at DESC").all() as any[]).map((r) => ({ ...r, intent: JSON.parse(r.json) }));
  }

  async startPaymentLink(mandateId: string, returnUrl: string) {
    const m = this.getMandate(mandateId);
    if (m.intent.payment_method === "solana") throw new GatewayError("USE_WALLET", "a Solana mandate links a wallet (Phantom), not a card");
    const { linkRef, approvalUrl } = await this.provider(m.intent.payment_method).startLink(mandateId, returnUrl);
    this.db.prepare("UPDATE mandates SET link_ref = ? WHERE id = ?").run(linkRef, mandateId);
    this.audit.append(mandateId, "gateway", "payment_method.link_started", "ბარათის მიბმის გვერდი შეიქმნა", { linkRef });
    return { approvalUrl };
  }

  /** Called from the bank callback or the return URL; verifies with the bank, never with the caller. */
  async confirmPaymentLink(mandateId: string): Promise<MandateRow> {
    const m = this.getMandate(mandateId);
    if (m.status === "active" || !m.link_ref) return m;
    const res = await this.provider(m.intent.payment_method).checkLink(m.link_ref);
    if (res.ok && res.methodRef) {
      // Conditional update: the bank callback and the browser return can race; only one wins and logs.
      const changed = this.db
        .prepare("UPDATE mandates SET status = 'active', rec_id = ?, card_mask = ? WHERE id = ? AND status = 'awaiting_payment_method'")
        .run(res.methodRef, res.display ?? null, mandateId).changes;
      if (changed && m.intent.payment_method === "solana") {
        const w = this.wallet(m);
        this.audit.append(mandateId, "solana", "payment_method.linked", `Phantom საფულემ (${res.display ?? "—"}) ხელი მოაწერა on-chain ლიმიტს: ${w ? formatUnits(w.allowance_units, w.decimals) : "?"} (delegate = Praice Gateway); მანდატი აქტიურია`, {
          display: res.display,
          rail: "solana",
          owner: w?.owner,
          token_account: w?.source,
          allowance_units: w?.allowance_units,
          rate: w?.rate,
          verified_via: "getAccountInfo (token account: delegate, delegated_amount)",
          explorer_url: w?.approve_tx ? explorerTx(w.approve_tx) : undefined,
        });
      } else if (changed) this.audit.append(mandateId, "bank", "payment_method.linked", `ბარათი მიება (${res.display ?? "—"}); მანდატი აქტიურია`, { display: res.display });
    }
    return this.getMandate(mandateId);
  }

  revokeMandate(mandateId: string) {
    this.db.prepare("UPDATE mandates SET status = 'revoked' WHERE id = ?").run(mandateId);
    this.audit.append(mandateId, "user", "mandate.revoked", "მომხმარებელმა მანდატი გააუქმა");
  }

  committedTetri(mandateId: string): number {
    // On Solana a refund returns the tokens but not the on-chain allowance, so refunds don't free budget there.
    if (this.getMandate(mandateId).intent.payment_method === "solana") {
      return (this.db.prepare("SELECT COALESCE(SUM(amount_tetri), 0) AS c FROM payments WHERE mandate_id = ? AND status IN ('pending','succeeded','refunded')").get(mandateId) as { c: number }).c;
    }
    const r = this.db
      .prepare("SELECT COALESCE(SUM(amount_tetri - refunded_tetri), 0) AS c FROM payments WHERE mandate_id = ? AND status IN ('pending','succeeded','refunded')")
      .get(mandateId) as { c: number };
    return r.c;
  }

  // ---------------------------------------------------------------- catalog observations
  recordSeenPrices(mandateId: string, products: Array<{ shop_id: string; product_id: string; price_gel: number; category: string }>) {
    const stmt = this.db.prepare(
      "INSERT INTO seen_prices (mandate_id, merchant_id, product_id, price_tetri, category) VALUES (?,?,?,?,?) " +
        "ON CONFLICT(mandate_id, merchant_id, product_id) DO UPDATE SET price_tetri = excluded.price_tetri",
    );
    for (const p of products) stmt.run(mandateId, p.shop_id, p.product_id, Math.round(p.price_gel * 100), p.category);
  }

  private seenPrices(mandateId: string): Map<string, number> {
    const rows = this.db.prepare("SELECT merchant_id, product_id, price_tetri FROM seen_prices WHERE mandate_id = ?").all(mandateId) as any[];
    return new Map(rows.map((r) => [`${r.merchant_id}:${r.product_id}`, r.price_tetri as number]));
  }

  // ---------------------------------------------------------------- carts
  async registerCart(mandateId: string, runId: string | null, cartJws: string): Promise<CartRow> {
    const unverified = JSON.parse(Buffer.from(cartJws.split(".")[1] ?? "", "base64url").toString("utf8"));
    const merchantId = String(unverified.merchant_id ?? "");
    let cart: CartMandate;
    let signatureValid = true;
    try {
      cart = CartMandate.parse(await verifyJws(cartJws, await merchantKey(merchantId), JWS_TYP.cart));
    } catch {
      signatureValid = false;
      cart = CartMandate.parse(unverified);
    }
    const cart_hash = hashObject(cart);
    this.db
      .prepare("INSERT OR IGNORE INTO carts (id, mandate_id, run_id, merchant_id, jws, json, cart_hash, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(cart.checkout_id, mandateId, runId, cart.merchant_id, cartJws, JSON.stringify(cart), cart_hash, signatureValid ? "proposed" : "invalid_signature", now());
    this.audit.append(mandateId, "merchant", "cart.signed", `${cart.merchant_name}: კალათა ${formatGel(cart.total_tetri)} (${cart.lines.map((l) => `${l.quantity}× ${l.title}`).join(", ")})`, {
      checkout_id: cart.checkout_id,
      merchant_id: cart.merchant_id,
      total_tetri: cart.total_tetri,
      cart_hash,
      signature_valid: signatureValid,
    });
    return this.getCart(cart.checkout_id);
  }

  getCart(id: string): CartRow {
    const r = this.db.prepare("SELECT * FROM carts WHERE id = ?").get(id) as any;
    if (!r) throw new GatewayError("CART_NOT_FOUND", `checkout ${id} not found — create a checkout first`);
    return { ...r, cart: JSON.parse(r.json), decision: r.decision_json ? JSON.parse(r.decision_json) : null };
  }

  private setCartStatus(id: string, status: string, decision?: PolicyResult) {
    if (decision) this.db.prepare("UPDATE carts SET status = ?, decision_json = ? WHERE id = ?").run(status, JSON.stringify(decision), id);
    else this.db.prepare("UPDATE carts SET status = ? WHERE id = ?").run(status, id);
  }

  // ---------------------------------------------------------------- purchase
  async submitPurchase(mandateId: string, checkoutId: string, justification: string): Promise<PurchaseOutcome> {
    const m = this.getMandate(mandateId);
    const c = this.getCart(checkoutId);
    if (c.mandate_id !== mandateId) throw new GatewayError("CART_NOT_IN_MANDATE", "this checkout belongs to a different mandate");
    const total_gel = c.cart.total_tetri / 100;

    // Idempotency: a cart that is paid, or being paid, is never charged twice.
    const live = this.livePayment(checkoutId);
    if (live?.status === "succeeded") return this.outcomeFromPayment(c, live, "ეს კალათა უკვე გადახდილია (განმეორებითი მოთხოვნა დაიგნორდა).");
    if (this.paying.has(checkoutId)) return this.paying.get(checkoutId)!;
    const pending = this.db.prepare("SELECT id FROM approvals WHERE cart_id = ? AND status = 'pending'").get(checkoutId) as { id: string } | undefined;
    if (pending) return { status: "needs_approval", checkout_id: checkoutId, total_gel, approval_id: pending.id, message: "უკვე ელოდება ადამიანის დადასტურებას." };

    this.db.prepare("UPDATE carts SET justification = ? WHERE id = ?").run(justification, checkoutId);
    const result = evaluate(m.intent, c.cart, {
      now: new Date(),
      mandateActive: m.status === "active",
      cartSignatureValid: c.status !== "invalid_signature",
      committedTetri: this.committedTetri(mandateId),
      seenPrices: this.seenPrices(mandateId),
    });
    if (this.labBypass.delete(mandateId) && result.reasons.some((r) => r.code === "OVER_BUDGET")) {
      // Dev lab: the Gateway's own budget rule is switched off for this one purchase, so the chain's limit is all that is left.
      result.reasons = result.reasons.filter((r) => r.code !== "OVER_BUDGET" && r.code !== "OVER_AUTO_APPROVE_LIMIT");
      result.decision = result.reasons.some((r) => r.severity === "deny") ? "DENY" : result.reasons.length ? "NEEDS_APPROVAL" : "ALLOW";
      this.audit.append(mandateId, "user", "lab.bypass_used", "შეტევის ლაბი: Gateway-ის ბიუჯეტის წესი ერთხელ გამოირთო (dev). ახლა მხოლოდ on-chain ლიმიტი იცავს", { checkout_id: checkoutId });
    }
    this.audit.append(mandateId, "policy", `policy.${result.decision.toLowerCase()}`, `${result.decision}: ${result.reasons.map((r) => r.message).join("; ") || "ყველა წესი დაკმაყოფილებულია"}`, {
      checkout_id: checkoutId,
      cart_hash: c.cart_hash,
      ...result,
    });

    if (result.decision === "DENY") {
      this.setCartStatus(checkoutId, "denied", result);
      return { status: "denied", checkout_id: checkoutId, total_gel, reasons: result.reasons, message: "Gateway-მ შესყიდვა დაბლოკა." };
    }
    if (result.decision === "NEEDS_APPROVAL") {
      this.setCartStatus(checkoutId, "awaiting_approval", result);
      const approval_id = `apr_${randomUUID().slice(0, 8)}`;
      this.db
        .prepare("INSERT INTO approvals (id, mandate_id, cart_id, reasons_json, justification, status, created_at) VALUES (?,?,?,?,?,?,?)")
        .run(approval_id, mandateId, checkoutId, JSON.stringify(result.reasons), justification, "pending", now());
      this.audit.append(mandateId, "gateway", "approval.requested", `საჭიროა ადამიანის დადასტურება (${formatGel(c.cart.total_tetri)})`, { approval_id, checkout_id: checkoutId });
      return { status: "needs_approval", checkout_id: checkoutId, total_gel, approval_id, reasons: result.reasons, message: "შესყიდვა შეჩერებულია, ველოდებით მომხმარებლის დადასტურებას." };
    }
    this.setCartStatus(checkoutId, "approved", result);
    return this.pay(checkoutId, "policy");
  }

  listApprovals(status?: string) {
    const rows = (status
      ? this.db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC").all(status)
      : this.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC LIMIT 50").all()) as any[];
    return rows.map(({ proof, ...r }) => ({ ...r, reasons: JSON.parse(r.reasons_json), cart: this.getCart(r.cart_id).cart, needs_passkey: Boolean(this.getMandate(r.mandate_id).user_proof) }));
  }

  getApproval(approvalId: string) {
    const a = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(approvalId) as any;
    if (!a) throw new GatewayError("APPROVAL_NOT_FOUND", "approval not found");
    return a;
  }

  /** Whether approving needs the user's passkey: yes when the mandate itself was signed with one. */
  approvalNeedsPasskey(approvalId: string): boolean {
    return Boolean(this.getMandate(this.getApproval(approvalId).mandate_id).user_proof);
  }

  /** WebAuthn options whose challenge is sha256("approve|<approval_id>|<cart_hash>"). */
  async approvalOptions(approvalId: string) {
    if (!this.passkeys) throw new GatewayError("PASSKEY_UNAVAILABLE", "passkeys are not enabled");
    const a = this.getApproval(approvalId);
    return this.passkeys.assertionOptions(approvalChallenge(approvalId, this.getCart(a.cart_id).cart_hash));
  }

  /**
   * Human decision. Approval authorises exactly this signed cart, nothing else. When the mandate was signed
   * with a passkey, approving needs a passkey assertion over this approval and cart hash; rejecting never does.
   */
  async decideApproval(approvalId: string, decision: "approved" | "rejected", opts: { response?: AuthenticationResponseJSON; via?: ApprovalChannel } = {}) {
    const a = this.getApproval(approvalId);
    if (a.status !== "pending") return a;
    const via = opts.via ?? "app";
    let approvedWith: string | null = null;
    let proof: PasskeyProof | null = null;
    if (decision === "approved") {
      if (this.approvalNeedsPasskey(approvalId)) {
        if (!opts.response || !this.passkeys) throw new GatewayError("PASSKEY_REQUIRED", "approving this purchase needs your passkey (open the app)");
        try {
          proof = await this.passkeys.verify(opts.response, approvalChallenge(approvalId, this.getCart(a.cart_id).cart_hash));
        } catch (e) {
          this.audit.append(a.mandate_id, "gateway", "approval.proof_rejected", "დადასტურების passkey ხელმოწერა არ დადასტურდა; გადახდა არ შესრულდა", { approval_id: approvalId, error: (e as Error).message.slice(0, 200) });
          throw new GatewayError((e as PasskeyError).code ?? "PASSKEY_INVALID", (e as Error).message);
        }
        approvedWith = "passkey";
      } else {
        approvedWith = via === "telegram" ? "telegram" : "click";
      }
    }
    // Conditional update: two decisions can race; only the first counts.
    const changed = this.db
      .prepare("UPDATE approvals SET status = ?, decided_at = ?, approved_with = ?, proof = ? WHERE id = ? AND status = 'pending'")
      .run(decision, now(), approvedWith, proof ? JSON.stringify(proof) : null, approvalId).changes;
    if (!changed) return this.getApproval(approvalId);
    const how = approvedWith === "passkey" ? " (passkey)" : via === "telegram" ? " (Telegram)" : "";
    this.audit.append(a.mandate_id, "human", `approval.${decision}`, (decision === "approved" ? "მომხმარებელმა დაადასტურა შესყიდვა" : "მომხმარებელმა უარყო შესყიდვა") + how, {
      approval_id: approvalId,
      checkout_id: a.cart_id,
      approved_with: approvedWith,
      approved_via: via,
      ...(proof ? { credential_id: proof.credential_id, challenge: proof.challenge } : {}),
    });
    if (decision === "approved") void this.pay(a.cart_id, "human");
    else this.setCartStatus(a.cart_id, "rejected");
    return { ...a, status: decision, approved_with: approvedWith };
  }

  /** Long-poll used by the agent while a human decides. */
  async waitForApproval(mandateId: string, approvalId: string, timeoutMs = 90_000): Promise<PurchaseOutcome> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const a = this.db.prepare("SELECT * FROM approvals WHERE id = ? AND mandate_id = ?").get(approvalId, mandateId) as any;
      if (!a) throw new GatewayError("APPROVAL_NOT_FOUND", "approval not found");
      if (a.status === "rejected") {
        return { status: "rejected", checkout_id: a.cart_id, message: "მომხმარებელმა შესყიდვა უარყო. არ სცადო ხელახლა იგივე კალათა." };
      }
      if (a.status === "approved") {
        const inflight = this.paying.get(a.cart_id);
        if (inflight) return inflight;
        const p = this.livePayment(a.cart_id) ?? this.lastPayment(a.cart_id);
        if (p && p.status !== "pending") return this.outcomeFromPayment(this.getCart(a.cart_id), p);
      }
      await sleep(500);
    }
    return { status: "needs_approval", checkout_id: "", approval_id: approvalId, message: "მომხმარებელს ჯერ არ უპასუხია. შეგიძლია ისევ დაელოდო ან აცნობო მომხმარებელს." };
  }

  private livePayment(cartId: string): PaymentRow | undefined {
    return this.db.prepare("SELECT * FROM payments WHERE cart_id = ? AND status IN ('pending','succeeded','refunded')").get(cartId) as PaymentRow | undefined;
  }

  private lastPayment(cartId: string): PaymentRow | undefined {
    return this.db.prepare("SELECT * FROM payments WHERE cart_id = ? ORDER BY created_at DESC LIMIT 1").get(cartId) as PaymentRow | undefined;
  }

  getPayment(id: string): PaymentRow {
    const p = this.db.prepare("SELECT * FROM payments WHERE id = ?").get(id) as PaymentRow | undefined;
    if (!p) throw new GatewayError("PAYMENT_NOT_FOUND", "payment not found");
    return p;
  }

  /**
   * Ask the payment provider again, now, for its own record of a payment (a read-only status call) and
   * compare it with the signed cart. The shop side is reported as it is: the order comes from our merchants
   * service, because the shops are not connected to Praice.
   */
  async paymentReceipt(id: string) {
    const p = this.getPayment(id);
    if (!p.provider_ref) throw new GatewayError("RECEIPT_NOT_FOUND", "this payment never reached the payment provider");
    // Flitt orders carry our payment id as their order id; anything else was paid on another rail (e.g. the local mock).
    const prov = this.provider(p.rail);
    if (prov.info?.name === "flitt" && p.provider_ref !== p.id) throw new GatewayError("RECEIPT_NOT_FOUND", "this payment was not made through Flitt (local mock)");
    const rp = await prov.getStatus(p.provider_ref);
    if (!rp.receipt) throw new GatewayError("RECEIPT_NOT_FOUND", "this payment rail keeps no provider record (local mock)");
    const c = this.getCart(p.cart_id);
    return {
      payment_id: p.id,
      checked_at: now(),
      status_path: this.provider(p.rail).info?.statusPath ?? null,
      receipt: rp.receipt,
      checks: receiptChecks(rp.receipt, { total_tetri: c.cart.total_tetri, cart_hash: c.cart_hash }, this.chainExpectation(p)),
      cart: {
        checkout_id: c.id,
        shop: c.cart.merchant_name,
        merchant_id: c.merchant_id,
        total_tetri: c.cart.total_tetri,
        cart_hash: c.cart_hash,
        lines: c.cart.lines.map((l) => ({ title: l.title, quantity: l.quantity })),
      },
      order: { id: p.order_id, simulated: true },
    };
  }

  listPayments(mandateId?: string): PaymentRow[] {
    return (mandateId
      ? this.db.prepare("SELECT * FROM payments WHERE mandate_id = ? ORDER BY created_at DESC").all(mandateId)
      : this.db.prepare("SELECT * FROM payments ORDER BY created_at DESC LIMIT 100").all()) as unknown as PaymentRow[];
  }

  private outcomeFromPayment(c: CartRow, p: PaymentRow, note?: string): PurchaseOutcome {
    const base = { checkout_id: c.id, total_gel: c.cart.total_tetri / 100, payment_id: p.id, result_code: p.result_code, explorer_url: p.explorer_url };
    if (p.rail === "solana") {
      const link = p.explorer_url ? ` Explorer: ${p.explorer_url}` : "";
      switch (p.status) {
        case "succeeded":
        case "refunded":
          return { ...base, status: "paid", order_id: p.order_id ?? undefined, message: note ?? `Solana devnet-მა დაადასტურა გადარიცხვა (test token); შეკვეთა ${p.order_id ?? "იქმნება"}.${link}` };
        case "declined": {
          const why = p.result_code === "InsufficientFunds" ? "on-chain ლიმიტი არ ყოფნის: მომხმარებლის Phantom-ში ხელმოწერილი ლიმიტი ამ თანხას არ ფარავს" : (p.result_code ?? "უცნობი მიზეზი");
          return { ...base, status: "payment_declined", message: `Solana-მ გადარიცხვა უარყო (${why}). თანხა არ ჩამოჭრილა. არ სცადო ხელახლა; აცნობე მომხმარებელს.${link}` };
        }
        case "pending":
          return { ...base, status: "payment_pending", message: `გადარიცხვა ჯერ არ დადასტურებულა ქსელში. შეამოწმე get_payment_status-ით.${link}` };
        default:
          return { ...base, status: "error", message: `გადახდის შეცდომა (${p.result_code ?? "unknown"}).` };
      }
    }
    switch (p.status) {
      case "succeeded":
      case "refunded":
        return { ...base, status: "paid", order_id: p.order_id ?? undefined, message: note ?? `გადახდა დადასტურდა ბანკის მიერ; შეკვეთა ${p.order_id ?? "იქმნება"}.` };
      case "declined":
        return { ...base, status: "payment_declined", message: `ბანკმა გადახდა უარყო (${p.result_code}). თანხა არ ჩამოჭრილა.` };
      case "pending":
        return { ...base, status: "payment_pending", message: "გადახდა ჯერ მუშავდება ბანკში. შეამოწმე სტატუსი get_payment_status-ით." };
      default:
        return { ...base, status: "error", message: `გადახდის შეცდომა (${p.result_code ?? "unknown"}).` };
    }
  }

  /** Issue the Payment Mandate, charge the rail, wait for the verified final status, complete the order. */
  pay(cartId: string, approvedBy: "policy" | "human"): Promise<PurchaseOutcome> {
    const existing = this.paying.get(cartId);
    if (existing) return existing;
    const run = this.doPay(cartId, approvedBy).finally(() => this.paying.delete(cartId));
    this.paying.set(cartId, run);
    return run;
  }

  private async doPay(cartId: string, approvedBy: "policy" | "human"): Promise<PurchaseOutcome> {
    const c = this.getCart(cartId);
    const m = this.getMandate(c.mandate_id);
    const live = this.livePayment(cartId);
    if (live) return this.outcomeFromPayment(c, live, "ეს კალათა უკვე გადახდილია.");
    if (m.status !== "active" || !m.rec_id) {
      return { status: "error", checkout_id: cartId, message: "მანდატს გადახდის მეთოდი არ აქვს მიბმული." };
    }
    // The user's passkey signature over the mandate is checked again before any money moves:
    // if the stored limits were changed after signing, the proof no longer matches and nothing is paid.
    if (!(await this.mandateProofValid(m))) {
      this.setCartStatus(cartId, "denied");
      this.audit.append(m.id, "gateway", "mandate.proof_invalid", "მანდატის passkey ხელმოწერა აღარ ემთხვევა შენახულ პირობებს — გადახდა დაიბლოკა", { checkout_id: cartId });
      return { status: "denied", checkout_id: cartId, message: "მანდატის ხელმოწერა ვერ დადასტურდა; გადახდა დაიბლოკა." };
    }
    const rail = m.intent.payment_method;
    const paymentId = `pay_${randomUUID().slice(0, 8)}`;
    const pm: PaymentMandate = {
      type: "payment_mandate",
      payment_mandate_id: paymentId,
      intent_mandate_id: m.id,
      cart_hash: c.cart_hash,
      checkout_id: c.id,
      merchant_id: c.merchant_id,
      amount_tetri: c.cart.total_tetri,
      currency: "GEL",
      rail,
      approved_by: approvedBy,
      issued_at: now(),
    };
    const pmJws = await signJws(pm, this.key, JWS_TYP.payment);
    this.db
      .prepare("INSERT INTO payments (id, mandate_id, cart_id, rail, amount_tetri, status, payment_mandate_jws, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(paymentId, m.id, cartId, rail, c.cart.total_tetri, "pending", pmJws, now(), now());
    this.setCartStatus(cartId, "paying");
    this.audit.append(m.id, "gateway", "payment_mandate.issued", `Payment Mandate გაიცა (${approvedBy === "human" ? "ადამიანის" : "პოლიტიკის"} დადასტურებით): ${formatGel(c.cart.total_tetri)} → ${c.cart.merchant_name}`, { payment_id: paymentId, cart_hash: c.cart_hash, rail, provider: this.provider(rail).info?.name });

    let railPayment: RailPayment;
    try {
      railPayment = await this.provider(rail).charge({
        paymentId,
        amountTetri: c.cart.total_tetri,
        description: `${c.cart.merchant_name} ${c.id}`,
        methodRef: m.rec_id,
        memo: c.cart_hash,
        merchantId: c.merchant_id,
        wallet: this.wallet(m) ?? undefined,
      });
    } catch (e) {
      this.db.prepare("UPDATE payments SET status = 'error', result_code = ?, updated_at = ? WHERE id = ?").run("rail_error", now(), paymentId);
      this.setCartStatus(cartId, "payment_failed");
      this.audit.append(m.id, railActor(rail), "payment.error", `გადახდის სისტემა მიუწვდომელია: ${(e as Error).message.slice(0, 160)}`, { payment_id: paymentId });
      return { status: "error", checkout_id: cartId, payment_id: paymentId, message: "გადახდის სისტემა დროებით მიუწვდომელია; თანხა არ ჩამოჭრილა. სცადე მოგვიანებით." };
    }
    this.db.prepare("UPDATE payments SET provider_ref = ?, explorer_url = ?, updated_at = ? WHERE id = ?").run(railPayment.providerRef, railPayment.explorerUrl ?? null, now(), paymentId);
    if (rail === "solana") {
      const w = this.wallet(m);
      const units = w ? tetriToUnits(c.cart.total_tetri, w.rate, w.decimals) : 0n;
      this.audit.append(m.id, "solana", "payment.submitted", `Solana devnet: transferChecked ${w ? formatUnits(units, w.decimals) : "?"} (${formatGel(c.cart.total_tetri)}) Gateway-ის, როგორც delegate-ის, ხელმოწერით; memo = კალათის hash`, {
        payment_id: paymentId,
        provider_ref: railPayment.providerRef,
        explorer_url: railPayment.explorerUrl,
        provider: "solana",
        amount_units: units.toString(),
        memo: c.cart_hash,
      });
    } else {
      this.audit.append(m.id, "bank", "payment.submitted", `გადახდა გაიგზავნა (${railPayment.providerRef}), სტატუსი: ${railPayment.status}`, { payment_id: paymentId, provider_ref: railPayment.providerRef, explorer_url: railPayment.explorerUrl, provider: this.provider(rail).info?.name });
    }

    // Wait for a final status. The bank callback may arrive first; either way we re-query the bank (or the chain).
    const deadline = Date.now() + (rail === "solana" ? 45_000 : 20_000);
    let p = this.getPayment(paymentId);
    while (p.status === "pending" && Date.now() < deadline) {
      await sleep(1000);
      p = this.getPayment(paymentId);
      if (p.status === "pending") await this.syncFromRail(paymentId, "poll");
      p = this.getPayment(paymentId);
    }
    return this.outcomeFromPayment(this.getCart(cartId), p);
  }

  /** Bank callback: body is only a payment id, so we verify by asking the bank. */
  async handleRailCallback(providerRef: string, rail: "tbc" | "solana" = "tbc") {
    const p = this.db.prepare("SELECT id, mandate_id FROM payments WHERE provider_ref = ?").get(providerRef) as { id: string; mandate_id: string } | undefined;
    const m = p ? undefined : (this.db.prepare("SELECT id FROM mandates WHERE link_ref = ?").get(providerRef) as { id: string } | undefined);
    this.audit.append(p?.mandate_id ?? m?.id ?? null, railActor(rail), "callback.received", `Callback: ${providerRef} (სტატუსს ვამოწმებთ ბანკთან, callback-ის შიგთავსს არ ვენდობით)`, { provider_ref: providerRef, known: Boolean(p || m) });
    if (p) return this.syncFromRail(p.id, "callback");
    if (m) await this.confirmPaymentLink(m.id); // card-link payment
  }

  private async syncFromRail(paymentId: string, source: "callback" | "poll") {
    const p = this.getPayment(paymentId);
    if (!p.provider_ref || p.status !== "pending") return;
    const rp = await this.provider(p.rail).getStatus(p.provider_ref);
    if (rp.status === "pending") return;
    const fresh = this.getPayment(paymentId);
    if (fresh.status !== "pending") return; // another path finalised it first
    const status = rp.status === "succeeded" ? "succeeded" : rp.status === "declined" ? "declined" : "error";
    this.db.prepare("UPDATE payments SET status = ?, result_code = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(status, rp.resultCode, now(), paymentId);
    // The provider's own record goes into the hash-chained log, with the comparison against the signed cart.
    const paidCart = this.getCart(p.cart_id);
    const proof = rp.receipt
      ? { receipt: rp.receipt, checks: receiptChecks(rp.receipt, { total_tetri: paidCart.cart.total_tetri, cart_hash: paidCart.cart_hash }, this.chainExpectation(p)) }
      : {};
    if (p.rail === "solana") {
      const err = rp.receipt?.chain?.err ?? (status !== "succeeded" ? { code: rp.resultCode ?? "failed", message: describeTokenError(rp.resultCode).message } : null);
      const sig = shortAddress(p.provider_ref);
      const text =
        status === "succeeded"
          ? `Solana devnet-ზე გადამოწმებული: გადარიცხვა დადასტურდა (tx ${sig}); თანხა, memo და ანგარიშები შემოწმდა`
          : `Solana-მ გადარიცხვა უარყო (tx ${sig}): ${err?.code ?? status}${err?.message ? `. ${err.message}` : ""}. თანხა არ ჩამოჭრილა`;
      this.audit.append(p.mandate_id, "solana", `payment.${status}`, text, { payment_id: paymentId, provider_ref: p.provider_ref, explorer_url: p.explorer_url, verified_via: "getTransaction (jsonParsed)", provider: "solana", source, amount_tetri: p.amount_tetri, error: err, ...proof });
    } else this.audit.append(p.mandate_id, "bank", `payment.${status}`, `${source === "callback" ? "Callback → " : ""}ბანკთან გადამოწმებული სტატუსი: ${status}${rp.resultCode ? ` (${rp.resultCode})` : ""}${rp.receipt?.provider_payment_id ? ` · Flitt ID ${rp.receipt.provider_payment_id}` : ""}`, { payment_id: paymentId, provider_ref: p.provider_ref, verified_via: this.provider(p.rail).info?.statusPath ?? "status", provider: this.provider(p.rail).info?.name, source, amount_tetri: p.amount_tetri, ...proof });

    if (status !== "succeeded") {
      this.setCartStatus(p.cart_id, "payment_failed");
      return;
    }
    // Money moved: hand the shop the signed Payment Mandate so it creates the order.
    const c = this.getCart(p.cart_id);
    const done = await merchantRest(`/shops/${c.merchant_id}/checkouts/${c.id}/complete`, { payment_mandate_jws: p.payment_mandate_jws, payment_ref: p.provider_ref }).catch(
      (e: Error) => ({ ok: false, status: 0, json: { error: e.message } }),
    );
    if (done.ok) {
      this.db.prepare("UPDATE payments SET order_id = ?, updated_at = ? WHERE id = ?").run(done.json.order_id, now(), paymentId);
      this.setCartStatus(c.id, "paid");
      this.audit.append(p.mandate_id, "merchant", "order.created", `${c.cart.merchant_name}: შეკვეთა ${done.json.order_id} შეიქმნა`, { order_id: done.json.order_id, payment_id: paymentId });
    } else {
      // Compensation: the shop could not fulfil, so the money goes straight back.
      this.audit.append(p.mandate_id, "merchant", "order.failed", `მაღაზიამ შეკვეთა ვერ შექმნა (${done.json.error ?? done.status}); იწყება ავტომატური დაბრუნება`, { payment_id: paymentId });
      await this.executeRefund(paymentId, p.amount_tetri, "order could not be created");
    }
  }

  // ---------------------------------------------------------------- refunds
  async requestRefund(mandateId: string, orderId: string, reason: string) {
    const p = this.db.prepare("SELECT * FROM payments WHERE order_id = ? AND mandate_id = ?").get(orderId, mandateId) as PaymentRow | undefined;
    if (!p) throw new GatewayError("ORDER_NOT_FOUND", `order ${orderId} not found under this mandate`);
    if (p.status === "refunded") return { status: "already_refunded", order_id: orderId };
    const c = this.getCart(p.cart_id);
    const decision = (await callMerchant(c.merchant_id, "request_refund", { order_id: orderId, reason })) as { refund?: { decided: string } };
    this.audit.append(mandateId, "merchant", "refund.decided", `მაღაზიის გადაწყვეტილება დაბრუნებაზე: ${decision.refund?.decided ?? "unknown"}`, { order_id: orderId, reason });
    if (decision.refund?.decided !== "approved") return { status: "refund_rejected_by_merchant", order_id: orderId, message: "მაღაზიამ დაბრუნება უარყო — შესაძლებელია დავის დაწყება ადამიანის მიერ." };
    const result = await this.executeRefund(p.id, p.amount_tetri - p.refunded_tetri, reason);
    if (result.ok) await merchantRest(`/shops/${c.merchant_id}/orders/${orderId}/refunded`, {});
    return { status: result.ok ? "refunded" : "refund_failed", order_id: orderId, amount_gel: (p.amount_tetri - p.refunded_tetri) / 100, message: result.message };
  }

  private async executeRefund(paymentId: string, amountTetri: number, reason: string) {
    const p = this.getPayment(paymentId);
    try {
      const w = p.rail === "solana" ? this.wallet(this.getMandate(p.mandate_id)) : null;
      const rp = await this.provider(p.rail).refund(p.provider_ref!, amountTetri, w ?? undefined);
      const refunded = rp.refundedTetri || amountTetri;
      this.db.prepare("UPDATE payments SET status = 'refunded', refunded_tetri = ?, updated_at = ? WHERE id = ?").run(refunded, now(), paymentId);
      // The payment keeps the charge's Explorer link; the refund's own link goes into the log.
      const onChain = w ? ` · ${formatUnits(tetriToUnits(refunded, w.rate, w.decimals), w.decimals)} treasury-დან საფულეში (on-chain ლიმიტი არ აღდგება)` : "";
      this.audit.append(p.mandate_id, railActor(p.rail), "payment.refunded", `თანხა დაბრუნდა: ${formatGel(refunded)}${onChain} (${reason})`, { payment_id: paymentId, explorer_url: rp.explorerUrl, refund_ref: rp.providerRef });
      return { ok: true, message: `${formatGel(refunded)} დაბრუნდა.` };
    } catch (e) {
      this.audit.append(p.mandate_id, railActor(p.rail), "refund.error", `დაბრუნება ვერ შესრულდა: ${(e as Error).message.slice(0, 160)}`, { payment_id: paymentId });
      return { ok: false, message: "დაბრუნება ვერ შესრულდა; საქმე გადაეცა ადამიანს." };
    }
  }

  // ---------------------------------------------------------------- Solana wallet (Phantom)
  /** GEL per 1 test USD, locked into the mandate when its wallet is linked: TBC's USD sell rate, or the fallback. */
  private async lockSolanaRate(): Promise<LockedRate> {
    try {
      const { getRates } = await import("./fx.ts");
      const fx = await getRates();
      if (fx?.rates.USD?.sell) return lockRate(fx.rates.USD.sell, "tbc", fx.fetched_at);
    } catch {
      /* fall back */
    }
    const { config } = await import("../../../packages/shared/src/config.ts");
    return lockRate(config.solanaGelPerUsdFallback, "fallback");
  }

  private solanaMandate(mandateId: string): MandateRow {
    const m = this.getMandate(mandateId);
    if (m.intent.payment_method !== "solana") throw new GatewayError("NOT_SOLANA", "this mandate pays by card");
    return m;
  }

  /** Build the spending-limit transaction for the user's wallet to sign (allowance = budget at the locked rate). */
  async solanaPrepareLink(mandateId: string, owner: string) {
    const m = this.solanaMandate(mandateId);
    if (m.status !== "awaiting_payment_method") throw new GatewayError("ALREADY_LINKED", "this mandate already has a wallet");
    const sol = this.solana();
    const rate = await this.lockSolanaRate();
    let prep;
    try {
      prep = await sol.prepareLink(mandateId, owner, m.intent.budget_tetri, rate);
    } catch (e) {
      throw new GatewayError((e as { code?: string }).code ?? "SOLANA_ERROR", (e as Error).message.slice(0, 200));
    }
    const w: WalletLink = { owner, source: prep.source, allowance_units: prep.allowance_units, decimals: prep.decimals, rate };
    this.db.prepare("UPDATE mandates SET wallet_json = ?, link_ref = ? WHERE id = ? AND status = 'awaiting_payment_method'").run(JSON.stringify(w), `${owner}:${prep.allowance_units}`, mandateId);
    this.audit.append(mandateId, "gateway", "payment_method.link_started", `Phantom-ის ხელმოწერის მოთხოვნა: on-chain ლიმიტი ${formatUnits(prep.allowance_units, prep.decimals)} = ${formatGel(m.intent.budget_tetri)} (კურსი ${rate.gel_per_usd} ₾, ${rate.source === "tbc" ? "TBC" : "სარეზერვო"})`, {
      rail: "solana",
      owner,
      token_account: prep.source,
      allowance_units: prep.allowance_units,
      top_up_units: prep.top_up_units,
      rate,
    });
    return { ...prep, rate, budget_tetri: m.intent.budget_tetri };
  }

  /** The wallet signed the limit: send it (or take the wallet's signature), wait for the chain, then activate from chain state. */
  async solanaSubmitLink(mandateId: string, prepareId: string, body: { transaction?: string; signature?: string }) {
    const m = this.solanaMandate(mandateId);
    let res;
    try {
      res = await this.solana().submit(prepareId, "link", mandateId, body);
    } catch (e) {
      throw new GatewayError((e as { code?: string }).code ?? "SOLANA_ERROR", (e as Error).message.slice(0, 200));
    }
    if (res.state !== "confirmed") {
      this.audit.append(mandateId, "solana", "payment_method.link_failed", `on-chain ლიმიტი ვერ დადასტურდა (${res.error?.code ?? res.state})`, { explorer_url: res.explorer_url, error: res.error });
      return { ...res, mandate: this.getMandate(mandateId) };
    }
    const w = this.wallet(m);
    if (w) this.db.prepare("UPDATE mandates SET wallet_json = ? WHERE id = ?").run(JSON.stringify({ ...w, approve_tx: res.signature, linked_at: now() }), mandateId);
    const after = await this.confirmPaymentLink(mandateId);
    if (after.status === "active") {
      // A token account has ONE delegate: this signature replaced the allowance of any older mandate on the same wallet.
      for (const old of this.listMandates()) {
        if (old.id === mandateId || old.status !== "active" || old.intent.payment_method !== "solana") continue;
        if (this.wallet(old)?.owner !== w?.owner) continue;
        this.db.prepare("UPDATE mandates SET status = 'revoked' WHERE id = ?").run(old.id);
        this.audit.append(old.id, "gateway", "mandate.revoked", `მანდატი ჩანაცვლდა: იმავე საფულემ ახალ მანდატს (${mandateId}) მოაწერა ხელი, on-chain ლიმიტი ახლა იმას ეკუთვნის`, { superseded_by: mandateId });
      }
    }
    return { ...res, mandate: after };
  }

  async solanaPrepareRevoke(mandateId: string) {
    const m = this.solanaMandate(mandateId);
    const w = this.wallet(m);
    if (!w || m.status !== "active") throw new GatewayError("NOT_LINKED", "no active wallet on this mandate");
    return this.solana().prepareRevoke(mandateId, w.owner);
  }

  async solanaSubmitRevoke(mandateId: string, prepareId: string, body: { transaction?: string; signature?: string }) {
    this.solanaMandate(mandateId);
    let res;
    try {
      res = await this.solana().submit(prepareId, "revoke", mandateId, body);
    } catch (e) {
      throw new GatewayError((e as { code?: string }).code ?? "SOLANA_ERROR", (e as Error).message.slice(0, 200));
    }
    if (res.state === "confirmed") {
      this.db.prepare("UPDATE mandates SET status = 'revoked' WHERE id = ?").run(mandateId);
      this.audit.append(mandateId, "user", "mandate.revoked", "მომხმარებელმა on-chain ლიმიტი გააუქმა Phantom-ში (SPL revoke); Gateway აღარ არის delegate", { rail: "solana", explorer_url: res.explorer_url });
    }
    return { ...res, mandate: this.getMandate(mandateId) };
  }

  /** The wallet as the chain has it now: balance and what is left of the allowance. Public data only. */
  async solanaWallet(mandateId: string) {
    const m = this.solanaMandate(mandateId);
    const w = this.wallet(m);
    const info = this.providers.get("solana")?.info?.chain ?? null;
    if (!w) return { linked: false, chain: info };
    const s = await this.solana().walletState(w.owner);
    return {
      linked: m.status === "active",
      chain: info,
      owner: w.owner,
      token_account: w.source,
      rate: w.rate,
      allowance_units: w.allowance_units,
      decimals: w.decimals,
      balance_units: s.amount_units,
      delegated_units: s.gateway_is_delegate ? s.delegated_units : "0",
      gateway_is_delegate: s.gateway_is_delegate,
      approve_explorer_url: w.approve_tx ? explorerTx(w.approve_tx) : null,
      checked_at: s.checked_at,
    };
  }

  /** Dev lab: the next purchase skips the Gateway's budget rule once. */
  labBypassBudgetOnce(mandateId: string) {
    const m = this.solanaMandate(mandateId);
    if (m.status !== "active") throw new GatewayError("NOT_LINKED", "link a wallet first");
    this.labBypass.add(mandateId);
    this.audit.append(mandateId, "user", "lab.bypass_armed", "შეტევის ლაბი (dev): შემდეგ შესყიდვაზე Gateway-ის ბიუჯეტის შემოწმება გამოირთვება. ეს ლაბის ტესტია, არა შენი შეკვეთა", {});
    return { armed: true };
  }

  /** Dev lab: move more than the allowance left, straight from the Gateway (no policy at all). The chain must refuse. */
  async labOverdraw(mandateId: string) {
    const m = this.solanaMandate(mandateId);
    const w = this.wallet(m);
    if (!w || m.status !== "active") throw new GatewayError("NOT_LINKED", "link a wallet first");
    const sol = this.solana();
    const left = BigInt((await sol.walletState(w.owner, true)).delegated_units);
    const units = left + 10n ** BigInt(w.decimals);
    const r = await sol.labRawTransfer(w, units, `praice:lab:overdraw:${mandateId}`);
    const refused = r.state === "failed";
    this.audit.append(mandateId, "solana", refused ? "lab.chain_refused" : "lab.chain_result", refused
      ? `შეტევის ლაბი (dev): Gateway-ის გვერდის ავლით ${formatUnits(units, w.decimals)} გადარიცხვის მცდელობა, დარჩენილი ლიმიტი ${formatUnits(left, w.decimals)}. ქსელმა უარყო: ${r.error?.code ?? "failed"}`
      : `შეტევის ლაბი (dev): მცდელობის შედეგი ${r.state}`, { explorer_url: r.explorer_url, error: r.error, units: units.toString(), left_units: left.toString() });
    return { ...r, units: units.toString(), left_units: left.toString() };
  }
}
