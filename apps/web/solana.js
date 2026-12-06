// Phantom through the Wallet Standard (no library): find the wallet, connect, and have it sign a transaction the
// Gateway prepared. The Gateway builds every transaction and pays its fee; the wallet only adds the owner's signature.
// We send the signed transaction back to the Gateway, which checks it is byte-for-byte the one it prepared.
// Devnet only: the chain id is fixed to solana:devnet.

const CHAIN = "solana:devnet";
const wallets = new Set();
const register = (...ws) => {
  ws.forEach((w) => wallets.add(w));
  return () => ws.forEach((w) => wallets.delete(w));
};
window.addEventListener("wallet-standard:register-wallet", (e) => {
  try {
    e.detail({ register });
  } catch {}
});
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));

const usable = (w) => w?.features?.["standard:connect"] && (w.features["solana:signTransaction"] || w.features["solana:signAndSendTransaction"]);

/** Phantom, once its extension has registered (it may take a moment after page load). */
export async function findPhantom(timeoutMs = 2000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const w = [...wallets].find((x) => /phantom/i.test(x.name) && usable(x));
    if (w || Date.now() > until) return w ?? null;
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function connect(wallet) {
  const { accounts } = await wallet.features["standard:connect"].connect();
  const account = accounts?.[0] ?? wallet.accounts?.[0];
  if (!account?.address) throw new Error("Phantom-მა ანგარიში არ მოგვცა");
  return account;
}

const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (u8) => btoa(String.fromCharCode(...u8));
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function toB58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

/**
 * Ask the wallet to sign the prepared transaction (base64 wire). Returns { transaction } (signed, for the Gateway to
 * send) or, for a wallet that can only sign-and-send, { signature }.
 */
export async function signPrepared(wallet, account, txB64) {
  const transaction = fromB64(txB64);
  const sign = wallet.features["solana:signTransaction"];
  if (sign) {
    const [out] = await sign.signTransaction({ account, transaction, chain: CHAIN });
    return { transaction: toB64(out.signedTransaction) };
  }
  const [out] = await wallet.features["solana:signAndSendTransaction"].signAndSendTransaction({ account, transaction, chain: CHAIN });
  return { signature: toB58(out.signature) };
}

export const shortAddr = (a) => (typeof a === "string" && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? "");

/** Base units → "12.34 tUSDC", rounded down like the Gateway. */
export function fmtUnits(units, decimals = 6, symbol = "tUSDC") {
  let u;
  try {
    u = BigInt(units ?? 0);
  } catch {
    return "—";
  }
  const scale = 10n ** BigInt(decimals);
  const cents = (u % scale) / 10n ** BigInt(Math.max(0, decimals - 2));
  return `${u / scale}.${String(cents).padStart(2, "0")} ${symbol}`;
}

export const isExplorer = (u) => typeof u === "string" && /^https:\/\/explorer\.solana\.com\/(tx|address)\/[1-9A-HJ-NP-Za-km-z]{32,90}\?cluster=devnet$/.test(u);
