import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateKey } from "../packages/shared/src/crypto.ts";
import { AuditLog } from "../services/gateway/src/audit.ts";
import { Gateway, receiptChecks } from "../services/gateway/src/core.ts";
import { openDb } from "../services/gateway/src/db.ts";
import { flittReceipt, flittSignature, flittSignatureValid, mapFlittStatus } from "../services/gateway/src/payments/flitt.ts";

const sha1 = (s: string) => createHash("sha1").update(s, "utf8").digest("hex");

describe("Flitt signature", () => {
  it("signs secret|values ordered by key name (the docs' worked example)", () => {
    const req = { server_callback_url: "http://myshop/callback/", order_id: "TestOrder2", currency: "GEL", merchant_id: 1549901, order_desc: "Test payment", amount: 1000 };
    expect(flittSignature(req, "test")).toBe(sha1("test|1000|GEL|1549901|Test payment|TestOrder2|http://myshop/callback/"));
  });

  it("leaves out empty values and the signature fields, keeps zero", () => {
    const params = { order_id: "o1", fee: "", rrn: null, reversal_amount: "0", signature: "x", response_signature_string: "y" };
    expect(flittSignature(params, "k")).toBe(sha1("k|o1|0"));
  });

  it("accepts a correctly signed response and rejects a tampered one", () => {
    const res: Record<string, string | number> = { order_id: "pay_1", order_status: "approved", amount: "1500", merchant_id: 1549901 };
    res.signature = flittSignature(res, "test");
    expect(flittSignatureValid(res, "test")).toBe(true);
    expect(flittSignatureValid({ ...res, amount: "1" }, "test")).toBe(false);
    expect(flittSignatureValid(res, "other-key")).toBe(false);
    expect(flittSignatureValid({ ...res, signature: "" }, "test")).toBe(false);
  });
});

describe("Flitt status mapping", () => {
  it("maps order_status and reversals to rail statuses", () => {
    expect(mapFlittStatus({ order_status: "approved", amount: "1500", reversal_amount: "0" })).toBe("succeeded");
    expect(mapFlittStatus({ order_status: "declined" })).toBe("declined");
    expect(mapFlittStatus({ order_status: "expired" })).toBe("declined");
    expect(mapFlittStatus({ order_status: "processing" })).toBe("pending");
    expect(mapFlittStatus({ order_status: "created" })).toBe("pending");
    expect(mapFlittStatus({ order_status: "approved", amount: "1500", reversal_amount: "700" })).toBe("partially_refunded");
    expect(mapFlittStatus({ order_status: "approved", amount: "1500", reversal_amount: "1500" })).toBe("refunded");
    expect(mapFlittStatus({ order_status: "reversed", amount: "1500", reversal_amount: "1500" })).toBe("refunded");
  });
});

describe("Flitt's record of a payment (receipt)", () => {
  const status = {
    order_id: "pay_1a2b3c4d",
    order_status: "approved",
    payment_id: 812345678,
    amount: "36400",
    currency: "GEL",
    masked_card: "444455XXXXXX1111",
    approval_code: "123456",
    rrn: "987654321012",
    order_time: "05.12.2026 14:03:11",
    merchant_data: "c0ffee",
    rectoken: "secret-card-token",
    signature: "abc",
    sender_email: "someone@example.com",
    additional_info: "{\"card_holder\":\"X\"}",
  };

  it("keeps only the whitelisted fields; never the card token or payer details", () => {
    const r = flittReceipt(status, "1549901");
    expect(r).toEqual({
      provider: "flitt",
      environment: "test",
      provider_order_id: "pay_1a2b3c4d",
      provider_payment_id: "812345678",
      status: "approved",
      amount_tetri: 36400,
      currency: "GEL",
      masked_card: "444455XXXXXX1111",
      approval_code: "123456",
      rrn: "987654321012",
      order_time: "05.12.2026 14:03:11",
      cart_hash_echo: "c0ffee",
    });
    const json = JSON.stringify(r);
    for (const leak of ["secret-card-token", "someone@example.com", "card_holder", "abc"]) expect(json).not.toContain(leak);
    expect(flittReceipt(status, "1700001").environment).toBe("live");
    expect(flittReceipt({ order_id: "o", order_status: "created" }, "1549901")).toMatchObject({ amount_tetri: null, masked_card: null, cart_hash_echo: null });
  });

  it("compares Flitt's amount and cart hash with the signed cart", () => {
    const r = flittReceipt(status, "1549901");
    expect(receiptChecks(r, { total_tetri: 36400, cart_hash: "c0ffee" })).toEqual({ amount_matches: true, cart_hash_matches: true });
    expect(receiptChecks(r, { total_tetri: 36401, cart_hash: "c0ffee" })).toEqual({ amount_matches: false, cart_hash_matches: true });
    expect(receiptChecks(r, { total_tetri: 36400, cart_hash: "other" })).toEqual({ amount_matches: true, cart_hash_matches: false });
  });

  it("has no receipt for an unknown payment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mandate-rc-"));
    const db = openDb(":memory:");
    const gw = new Gateway({ db, audit: new AuditLog(db), key: await loadOrCreateKey(join(dir, "g.json"), "g"), userKey: await loadOrCreateKey(join(dir, "u.json"), "u"), providers: [] });
    await expect(gw.paymentReceipt("pay_nope")).rejects.toMatchObject({ code: "PAYMENT_NOT_FOUND" });
  });
});
