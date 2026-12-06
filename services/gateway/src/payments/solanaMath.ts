// Pure helpers for the Solana Devnet rail: GEL → test-token conversion, verification of a parsed transfer
// against what the Gateway expected, and plain-language reasons for on-chain token errors. No network here.

export const CLUSTER = "devnet" as const;
export const TOKEN_SYMBOL = "tUSDC";
export const TOKEN_NAME = "Praice test USDC";

export const explorerTx = (signature: string) => `https://explorer.solana.com/tx/${encodeURIComponent(signature)}?cluster=${CLUSTER}`;
export const explorerAddress = (addr: string) => `https://explorer.solana.com/address/${encodeURIComponent(addr)}?cluster=${CLUSTER}`;
export const shortAddress = (addr: string) => (addr.length > 10 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr);

/**
 * The rate locked into a mandate when its wallet is linked: GEL per 1 test-USD, as an exact fraction
 * (num / den), so the on-chain amounts are reproducible.
 */
export interface LockedRate {
  gel_per_usd: number;
  num: string; // bigint as string (JSON-safe)
  den: string;
  source: "tbc" | "fallback";
  at: string;
}

export function lockRate(gelPerUsd: number, source: LockedRate["source"], at = new Date().toISOString()): LockedRate {
  if (!Number.isFinite(gelPerUsd) || gelPerUsd <= 0 || gelPerUsd > 1000) throw new Error(`bad GEL/USD rate ${gelPerUsd}`);
  const den = 1_000_000n;
  const num = BigInt(Math.round(gelPerUsd * 1_000_000));
  return { gel_per_usd: Number(num) / 1_000_000, num: num.toString(), den: den.toString(), source, at };
}

/**
 * GEL (in tetri) → token base units at the locked rate, rounded DOWN. Rounding down means the sum of the
 * charges can never exceed the allowance computed from the budget the same way.
 *   units = tetri / 100 GEL  ÷  (num/den) GEL per USD  ×  10^decimals
 */
export function tetriToUnits(tetri: number, rate: Pick<LockedRate, "num" | "den">, decimals = 6): bigint {
  if (!Number.isInteger(tetri) || tetri < 0) throw new Error(`bad amount ${tetri}`);
  const num = BigInt(rate.num);
  const den = BigInt(rate.den);
  if (num <= 0n || den <= 0n) throw new Error("bad rate");
  return (BigInt(tetri) * den * 10n ** BigInt(decimals)) / (100n * num);
}

/** Base units → "12.34 tUSDC" (two decimals, rounded down, so a displayed amount is never more than real). */
export function formatUnits(units: bigint | string | number, decimals = 6, symbol = TOKEN_SYMBOL): string {
  const u = BigInt(units);
  const neg = u < 0n;
  const abs = neg ? -u : u;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const cents = (abs % scale) / 10n ** BigInt(Math.max(0, decimals - 2));
  return `${neg ? "-" : ""}${whole}.${cents.toString().padStart(2, "0")} ${symbol}`;
}

/** SPL Token program errors (custom error codes), with a plain Georgian explanation. */
const TOKEN_ERRORS: Record<number, [string, string]> = {
  0: ["NotRentExempt", "ანგარიში rent-exempt არ არის"],
  1: ["InsufficientFunds", "არასაკმარისი თანხა ან on-chain ლიმიტი (delegated amount) ამოიწურა"],
  2: ["InvalidMint", "არასწორი ტოკენი (mint)"],
  3: ["MintMismatch", "ანგარიში სხვა ტოკენისაა"],
  4: ["OwnerMismatch", "ხელმომწერს ამ ანგარიშზე უფლება არ აქვს (delegate არ არის ან გაუქმებულია)"],
  5: ["FixedSupply", "ტოკენის მარაგი ფიქსირებულია"],
  13: ["UninitializedState", "ანგარიში ინიციალიზებული არ არის"],
  17: ["AccountFrozen", "ანგარიში გაყინულია"],
  18: ["MintDecimalsMismatch", "ათწილადების რაოდენობა არ ემთხვევა"],
};

/** RPC answers carry u64 values as BigInt; turn them into numbers/strings so errors can be logged as JSON. */
export function plainJson(v: unknown): unknown {
  if (typeof v === "bigint") return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= -BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
  if (Array.isArray(v)) return v.map(plainJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plainJson(x)]));
  return v;
}

/** `meta.err` of a failed transaction → { code, message }. */
export function describeTokenError(raw: unknown): { code: string; message: string } {
  const err = plainJson(raw);
  if (err === null || err === undefined) return { code: "ok", message: "" };
  if (typeof err === "string") return { code: err, message: err };
  const ie = (err as { InstructionError?: [number, unknown] }).InstructionError;
  if (Array.isArray(ie)) {
    const [index, inner] = ie;
    const custom = typeof inner === "object" && inner !== null ? (inner as { Custom?: number }).Custom : undefined;
    if (typeof custom === "number") {
      const known = TOKEN_ERRORS[custom];
      return known ? { code: known[0], message: known[1] } : { code: `Custom(${custom})`, message: `ინსტრუქციის შეცდომა #${index}: Custom ${custom}` };
    }
    return { code: typeof inner === "string" ? inner : "InstructionError", message: `ინსტრუქციის შეცდომა #${index}: ${JSON.stringify(inner)}` };
  }
  const key = Object.keys(err as object)[0] ?? "error";
  return { code: key, message: JSON.stringify(err).slice(0, 160) };
}

/** What a charge must look like on chain. */
export interface ExpectedTransfer {
  mint: string;
  source: string;
  destination: string;
  authority: string;
  amount_units: bigint | string;
  decimals: number;
  memo: string;
}

/** What the chain says the transaction did (from getTransaction, jsonParsed). */
export interface FoundTransfer {
  ok: boolean; // meta.err === null
  err: unknown;
  slot: number | null;
  block_time: number | null;
  mint: string | null;
  source: string | null;
  destination: string | null;
  authority: string | null;
  amount_units: string | null;
  decimals: number | null;
  memo: string | null;
}

type ParsedIx = { program?: string; programId?: string; parsed?: unknown };

/** Reads the token transfer and the memo out of a jsonParsed transaction (top-level instructions). */
export function readTransfer(tx: any): FoundTransfer {
  const ixs: ParsedIx[] = tx?.transaction?.message?.instructions ?? [];
  const transfer = ixs.find((i) => i.program === "spl-token" && (i.parsed as any)?.type === "transferChecked");
  const memoIx = ixs.find((i) => i.program === "spl-memo");
  const info = (transfer?.parsed as any)?.info ?? {};
  const memo = typeof memoIx?.parsed === "string" ? memoIx.parsed : null;
  return {
    ok: tx?.meta?.err === null || tx?.meta?.err === undefined ? Boolean(tx?.meta) : false,
    err: plainJson(tx?.meta?.err ?? null),
    slot: typeof tx?.slot === "number" || typeof tx?.slot === "bigint" ? Number(tx.slot) : null,
    block_time: tx?.blockTime !== undefined && tx?.blockTime !== null ? Number(tx.blockTime) : null,
    mint: info.mint ?? null,
    source: info.source ?? null,
    destination: info.destination ?? null,
    authority: info.authority ?? info.multisigAuthority ?? null,
    amount_units: info.tokenAmount?.amount !== undefined ? String(info.tokenAmount.amount) : null,
    decimals: info.tokenAmount?.decimals !== undefined ? Number(info.tokenAmount.decimals) : null,
    memo,
  };
}

export interface TransferCheck {
  name: "succeeded" | "mint" | "source" | "destination" | "authority" | "amount" | "memo";
  ok: boolean;
}

/** Compare what the chain did with what the Gateway signed off on. Every check must pass. */
export function verifyTransfer(found: FoundTransfer, expected: ExpectedTransfer): { ok: boolean; checks: TransferCheck[] } {
  const checks: TransferCheck[] = [
    { name: "succeeded", ok: found.ok },
    { name: "mint", ok: found.mint === expected.mint },
    { name: "source", ok: found.source === expected.source },
    { name: "destination", ok: found.destination === expected.destination },
    { name: "authority", ok: found.authority === expected.authority },
    { name: "amount", ok: found.amount_units !== null && BigInt(found.amount_units) === BigInt(expected.amount_units) && found.decimals === expected.decimals },
    { name: "memo", ok: found.memo === expected.memo },
  ];
  return { ok: checks.every((c) => c.ok), checks };
}
