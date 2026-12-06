import { describe, expect, it } from "vitest";
import {
  describeTokenError,
  explorerTx,
  formatUnits,
  lockRate,
  readTransfer,
  tetriToUnits,
  verifyTransfer,
} from "../services/gateway/src/payments/solanaMath.ts";

const MINT = "Mint111111111111111111111111111111111111111";
const SRC = "Src1111111111111111111111111111111111111111";
const DST = "Dst1111111111111111111111111111111111111111";
const GW = "Gw11111111111111111111111111111111111111111";

function parsedTx(over: { err?: unknown; amount?: string; memo?: string; authority?: string } = {}) {
  return {
    slot: 123,
    blockTime: 1_760_000_000,
    meta: { err: over.err ?? null },
    transaction: {
      message: {
        instructions: [
          {
            program: "spl-token",
            parsed: {
              type: "transferChecked",
              info: {
                mint: MINT,
                source: SRC,
                destination: DST,
                authority: over.authority ?? GW,
                tokenAmount: { amount: over.amount ?? "1851851", decimals: 6, uiAmount: 1.851851 },
              },
            },
          },
          { program: "spl-memo", parsed: over.memo ?? "cart_hash_abc" },
        ],
      },
    },
  };
}

describe("solana math", () => {
  it("converts GEL to token units at the locked rate, rounding down", () => {
    const r = lockRate(2.7, "fallback");
    expect(r.num).toBe("2700000");
    expect(tetriToUnits(500, r)).toBe(1_851_851n); // 5 ₾ / 2.70 = 1.851851… → down
    expect(tetriToUnits(270, r)).toBe(1_000_000n); // exactly 1 tUSDC
    expect(tetriToUnits(0, r)).toBe(0n);
  });

  it("never lets charges add up to more than the allowance", () => {
    const r = lockRate(2.6871, "tbc");
    const budget = tetriToUnits(50_000, r);
    const parts = [12_345, 9_999, 27_656].map((t) => tetriToUnits(t, r));
    expect(parts.reduce((a, b) => a + b, 0n) <= budget).toBe(true);
  });

  it("rejects bad input", () => {
    expect(() => tetriToUnits(-1, lockRate(2.7, "fallback"))).toThrow();
    expect(() => tetriToUnits(1.5, lockRate(2.7, "fallback"))).toThrow();
    expect(() => lockRate(0, "fallback")).toThrow();
    expect(() => lockRate(Number.NaN, "fallback")).toThrow();
  });

  it("formats units without rounding up", () => {
    expect(formatUnits(1_851_851n)).toBe("1.85 tUSDC");
    expect(formatUnits("1999999")).toBe("1.99 tUSDC");
    expect(formatUnits(0)).toBe("0.00 tUSDC");
  });

  it("builds devnet explorer links only", () => {
    expect(explorerTx("5abc")).toBe("https://explorer.solana.com/tx/5abc?cluster=devnet");
  });

  it("explains token program errors", () => {
    expect(describeTokenError({ InstructionError: [1, { Custom: 1 }] }).code).toBe("InsufficientFunds");
    // the RPC client returns u64 values as BigInt
    expect(describeTokenError({ InstructionError: [0n, { Custom: 1n }] }).code).toBe("InsufficientFunds");
    expect(() => JSON.stringify(describeTokenError({ InstructionError: [0n, { Weird: 5n }] }))).not.toThrow();
    expect(describeTokenError({ InstructionError: [0, { Custom: 4 }] }).code).toBe("OwnerMismatch");
    expect(describeTokenError({ InstructionError: [0, { Custom: 99 }] }).code).toBe("Custom(99)");
    expect(describeTokenError(null).code).toBe("ok");
    expect(describeTokenError("BlockhashNotFound").code).toBe("BlockhashNotFound");
  });
});

describe("solana transfer verification", () => {
  const expected = { mint: MINT, source: SRC, destination: DST, authority: GW, amount_units: 1_851_851n, decimals: 6, memo: "cart_hash_abc" };

  it("accepts the transfer the Gateway signed off on", () => {
    const v = verifyTransfer(readTransfer(parsedTx()), expected);
    expect(v.ok).toBe(true);
    expect(v.checks.every((c) => c.ok)).toBe(true);
  });

  it("flags a different amount, memo or signer", () => {
    expect(verifyTransfer(readTransfer(parsedTx({ amount: "1851852" })), expected).checks.find((c) => c.name === "amount")?.ok).toBe(false);
    expect(verifyTransfer(readTransfer(parsedTx({ memo: "other" })), expected).checks.find((c) => c.name === "memo")?.ok).toBe(false);
    expect(verifyTransfer(readTransfer(parsedTx({ authority: SRC })), expected).checks.find((c) => c.name === "authority")?.ok).toBe(false);
  });

  it("treats a failed transaction as not paid", () => {
    const found = readTransfer(parsedTx({ err: { InstructionError: [1, { Custom: 1 }] } }));
    expect(found.ok).toBe(false);
    expect(verifyTransfer(found, expected).ok).toBe(false);
  });

  it("treats a missing transaction as not paid", () => {
    expect(readTransfer(null).ok).toBe(false);
  });
});
