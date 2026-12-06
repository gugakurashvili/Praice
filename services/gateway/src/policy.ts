// Deterministic policy engine. No LLM is involved in deciding whether money moves:
// the same mandate + cart + context always gives the same decision, and every rule is unit-tested.
import { formatGel, type CartMandate, type IntentMandate } from "../../../packages/shared/src/types.ts";

export type Decision = "ALLOW" | "NEEDS_APPROVAL" | "DENY";

export type ReasonCode =
  | "MANDATE_NOT_ACTIVE"
  | "MANDATE_EXPIRED"
  | "CART_SIGNATURE_INVALID"
  | "CART_EXPIRED"
  | "MERCHANT_NOT_ALLOWED"
  | "CATEGORY_NOT_ALLOWED"
  | "QUANTITY_LIMIT"
  | "PRICE_MISMATCH"
  | "TOTAL_MISMATCH"
  | "UNVERIFIED_PRICE"
  | "OVER_AUTO_APPROVE_LIMIT"
  | "OVER_BUDGET";

export interface Reason {
  code: ReasonCode;
  severity: "deny" | "approval";
  message: string;
}

export interface PolicyContext {
  now: Date;
  mandateActive: boolean;
  cartSignatureValid: boolean;
  /** Money already committed under this mandate (succeeded + pending − refunded), in tetri. */
  committedTetri: number;
  /** Listing price the agent was shown for each product, keyed `${merchant}:${product}`. */
  seenPrices: Map<string, number>;
}

export interface PolicyResult {
  decision: Decision;
  reasons: Reason[];
  remaining_budget_tetri: number;
}

export function evaluate(intent: IntentMandate, cart: CartMandate, ctx: PolicyContext): PolicyResult {
  const reasons: Reason[] = [];
  const deny = (code: ReasonCode, message: string) => reasons.push({ code, severity: "deny", message });
  const ask = (code: ReasonCode, message: string) => reasons.push({ code, severity: "approval", message });

  if (!ctx.mandateActive) deny("MANDATE_NOT_ACTIVE", "მანდატი აქტიური არ არის (გადახდის მეთოდი არ არის მიბმული ან გაუქმებულია)");
  if (ctx.now > new Date(intent.expires_at)) deny("MANDATE_EXPIRED", "მანდატის ვადა ამოიწურა");
  if (!ctx.cartSignatureValid) deny("CART_SIGNATURE_INVALID", "კალათის ხელმოწერა მაღაზიის გასაღებით არ დასტურდება");
  if (ctx.now > new Date(cart.expires_at)) deny("CART_EXPIRED", "კალათის ვადა ამოიწურა — შექმენით ახალი");
  if (!intent.allowed_merchants.includes(cart.merchant_id)) {
    deny("MERCHANT_NOT_ALLOWED", `მაღაზია ${cart.merchant_id} მანდატში ნებადართული არ არის`);
  }

  for (const line of cart.lines) {
    if (!intent.allowed_categories.includes(line.category)) {
      deny("CATEGORY_NOT_ALLOWED", `კატეგორია "${line.category}" (${line.title}) მანდატით ნებადართული არ არის`);
    }
    if (line.quantity > intent.max_quantity_per_item) {
      deny("QUANTITY_LIMIT", `${line.title}: რაოდენობა ${line.quantity} აღემატება ლიმიტს (${intent.max_quantity_per_item})`);
    }
    if (line.line_total_tetri !== line.unit_price_tetri * line.quantity) {
      deny("TOTAL_MISMATCH", `${line.title}: ხაზის ჯამი არ ემთხვევა ფასს × რაოდენობას`);
    }
    const seen = ctx.seenPrices.get(`${cart.merchant_id}:${line.product_id}`);
    if (seen === undefined) {
      ask("UNVERIFIED_PRICE", `${line.title}: აგენტს ეს ფასი კატალოგში არ უნახავს — საჭიროა გადამოწმება`);
    } else if (line.unit_price_tetri > seen) {
      deny(
        "PRICE_MISMATCH",
        `${line.title}: გადახდისას ფასი ${formatGel(line.unit_price_tetri)}, კატალოგში კი ${formatGel(seen)} იყო (bait-and-switch)`,
      );
    }
  }

  const linesTotal = cart.lines.reduce((s, l) => s + l.line_total_tetri, 0);
  if (linesTotal + cart.shipping_tetri !== cart.total_tetri) deny("TOTAL_MISMATCH", "კალათის ჯამი არ ემთხვევა ხაზების ჯამს + მიწოდებას");

  const remaining = intent.budget_tetri - ctx.committedTetri;
  if (cart.total_tetri > remaining) {
    ask("OVER_BUDGET", `ჯამი ${formatGel(cart.total_tetri)} აღემატება დარჩენილ ბიუჯეტს ${formatGel(Math.max(remaining, 0))}`);
  } else if (cart.total_tetri > intent.auto_approve_limit_tetri) {
    ask("OVER_AUTO_APPROVE_LIMIT", `ჯამი ${formatGel(cart.total_tetri)} აღემატება ავტომატური დადასტურების ლიმიტს ${formatGel(intent.auto_approve_limit_tetri)}`);
  }

  const decision: Decision = reasons.some((r) => r.severity === "deny")
    ? "DENY"
    : reasons.length > 0
      ? "NEEDS_APPROVAL"
      : "ALLOW";
  return { decision, reasons, remaining_budget_tetri: remaining };
}
