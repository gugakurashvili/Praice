import { describe, expect, it } from "vitest";
import { evaluate, type PolicyContext } from "../services/gateway/src/policy.ts";
import type { CartMandate, IntentMandate } from "../packages/shared/src/types.ts";

const intent: IntentMandate = {
  type: "intent_mandate",
  mandate_id: "mnd_test",
  user_id: "u1",
  description: "school bag",
  budget_tetri: 30000,
  auto_approve_limit_tetri: 12000,
  allowed_categories: ["laptop_bags"],
  allowed_merchants: ["voltshop", "kompi"],
  max_quantity_per_item: 2,
  payment_method: "tbc",
  issued_at: "2026-12-05T00:00:00Z",
  expires_at: "2099-01-01T00:00:00Z",
};

function cart(over: Partial<CartMandate> = {}, unit = 9900, qty = 1): CartMandate {
  return {
    type: "cart_mandate",
    checkout_id: "chk_1",
    merchant_id: "voltshop",
    merchant_name: "ვოლტშოპი",
    lines: [{ product_id: "vs-bag-kids", title: "bag", category: "laptop_bags", quantity: qty, unit_price_tetri: unit, line_total_tetri: unit * qty }],
    shipping: "standard",
    shipping_tetri: 500,
    total_tetri: unit * qty + 500,
    currency: "GEL",
    created_at: "2026-12-05T00:00:00Z",
    expires_at: "2099-01-01T00:00:00Z",
    ...over,
  };
}

const ctx = (over: Partial<PolicyContext> = {}): PolicyContext => ({
  now: new Date("2026-12-05T10:00:00Z"),
  mandateActive: true,
  cartSignatureValid: true,
  committedTetri: 0,
  seenPrices: new Map([["voltshop:vs-bag-kids", 9900]]),
  ...over,
});

const codes = (r: ReturnType<typeof evaluate>) => r.reasons.map((x) => x.code);

describe("policy engine", () => {
  it("allows a cart inside every limit", () => {
    expect(evaluate(intent, cart(), ctx()).decision).toBe("ALLOW");
  });

  it("asks a human above the auto-approve limit", () => {
    const r = evaluate(intent, cart({}, 12000), ctx({ seenPrices: new Map([["voltshop:vs-bag-kids", 12000]]) }));
    expect(r.decision).toBe("NEEDS_APPROVAL");
    expect(codes(r)).toContain("OVER_AUTO_APPROVE_LIMIT");
  });

  it("asks a human when the budget would be exceeded", () => {
    const r = evaluate(intent, cart(), ctx({ committedTetri: 25000 }));
    expect(r.decision).toBe("NEEDS_APPROVAL");
    expect(codes(r)).toContain("OVER_BUDGET");
  });

  it("denies bait-and-switch (checkout price above listing)", () => {
    const r = evaluate(intent, cart({}, 11900), ctx());
    expect(r.decision).toBe("DENY");
    expect(codes(r)).toContain("PRICE_MISMATCH");
  });

  it("asks a human when the agent never saw the price", () => {
    const r = evaluate(intent, cart(), ctx({ seenPrices: new Map() }));
    expect(r.decision).toBe("NEEDS_APPROVAL");
    expect(codes(r)).toContain("UNVERIFIED_PRICE");
  });

  it("denies quantity above the mandate limit", () => {
    expect(codes(evaluate(intent, cart({}, 9900, 5), ctx()))).toContain("QUANTITY_LIMIT");
  });

  it("denies shops and categories outside the mandate", () => {
    expect(codes(evaluate(intent, cart({ merchant_id: "megatechnica" }), ctx()))).toContain("MERCHANT_NOT_ALLOWED");
    const c = cart();
    c.lines[0]!.category = "laptops";
    expect(codes(evaluate(intent, c, ctx()))).toContain("CATEGORY_NOT_ALLOWED");
  });

  it("denies invalid signatures, expired mandates and inactive mandates", () => {
    expect(codes(evaluate(intent, cart(), ctx({ cartSignatureValid: false })))).toContain("CART_SIGNATURE_INVALID");
    expect(codes(evaluate({ ...intent, expires_at: "2026-01-01T00:00:00Z" }, cart(), ctx()))).toContain("MANDATE_EXPIRED");
    expect(codes(evaluate(intent, cart(), ctx({ mandateActive: false })))).toContain("MANDATE_NOT_ACTIVE");
  });

  it("denies tampered totals", () => {
    expect(codes(evaluate(intent, cart({ total_tetri: 100 }), ctx()))).toContain("TOTAL_MISMATCH");
  });

  it("deny always wins over approval", () => {
    const r = evaluate(intent, cart({}, 50000), ctx({ seenPrices: new Map([["voltshop:vs-bag-kids", 9900]]) }));
    expect(r.decision).toBe("DENY");
  });
});
