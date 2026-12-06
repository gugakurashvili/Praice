// Solana Devnet rail check, outside the app:
//   npm run solana:check
// A local test keypair plays the user's wallet (no SOL needed: the Gateway pays every fee).
// 1. link: the "user" signs the spending limit (approveChecked, Gateway = delegate, 20 ₾ at the locked rate)
// 2. charge 5 ₾ as delegate with a cart-hash memo, read it back from the chain and verify every field
// 3. refund it from the treasury
// 4. try to move more than what is left of the allowance, bypassing the Gateway: the chain must refuse it
// 5. revoke the allowance (signed by the "user"); the Gateway is no longer delegate
// Prints every Explorer link. Devnet and test tokens only.
import { getBase64EncodedWireTransaction, getBase64Encoder, getTransactionDecoder, partiallySignTransaction } from "@solana/kit";
import { resolve } from "node:path";
import { config, DATA_DIR } from "../packages/shared/src/config.ts";
import { getRates } from "../services/gateway/src/fx.ts";
import { SolanaProvider } from "../services/gateway/src/payments/solana.ts";
import { loadGatewaySigner } from "../services/gateway/src/payments/solanaChain.ts";
import { formatUnits, lockRate, tetriToUnits, verifyTransfer, readTransfer } from "../services/gateway/src/payments/solanaMath.ts";
import type { WalletLink } from "../services/gateway/src/payments/provider.ts";

let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "✅" : "❌"} ${label}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};
const link = (label: string, url: string) => console.log(`   ${label}: ${url}`);

const provider = await SolanaProvider.create();
const user = (await loadGatewaySigner(resolve(DATA_DIR, "keys", "solana-check-user.json")))!;
const { mint, treasury, decimals, symbol } = provider.setup;
console.log("Praice · Solana Devnet rail check");
console.log(`  gateway   ${provider.gateway}\n  mint      ${mint} (${symbol})\n  treasury  ${treasury}\n  test user ${user.address}\n`);

const fx = await getRates();
const rate = fx?.rates.USD ? lockRate(fx.rates.USD.sell, "tbc") : lockRate(config.solanaGelPerUsdFallback, "fallback");
console.log(`  rate      1 ${symbol} = ${rate.gel_per_usd} ₾ (${rate.source})\n`);

/** What the wallet does: add the owner's signature to the prepared transaction. */
async function walletSign(wire: string) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const signed = await partiallySignTransaction([user.keyPair], tx);
  return getBase64EncodedWireTransaction(signed);
}

// 1. link
const budget = 2000; // 20 ₾
const prep = await provider.prepareLink("solana-check", user.address, budget, rate);
const linked = await provider.submit(prep.prepare_id, "link", "solana-check", { transaction: await walletSign(prep.transaction) });
check(`spending limit signed: ${formatUnits(prep.allowance_units, decimals, symbol)} (${linked.state})`, linked.state === "confirmed", linked.error);
link("approve tx", linked.explorer_url);
const ok = await provider.checkLink(`${user.address}:${prep.allowance_units}`);
check(`chain shows the Gateway as delegate for ≥ the allowance`, ok.ok);
const wallet: WalletLink = { owner: user.address, source: prep.source, allowance_units: prep.allowance_units, decimals, rate };

// 2. charge
const memo = `solana-check-${Date.now().toString(36)}`;
const charged = await provider.charge({ paymentId: memo, amountTetri: 500, description: "check", methodRef: user.address, memo, merchantId: "megatechnica", wallet });
let st = await provider.getStatus(charged.providerRef);
for (let i = 0; i < 45 && st.status === "pending"; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  st = await provider.getStatus(charged.providerRef);
}
check(`charge 5 ₾ = ${formatUnits(tetriToUnits(500, rate, decimals), decimals, symbol)}: ${st.status}`, st.status === "succeeded", st.resultCode);
link("charge tx", charged.explorerUrl!);
const c = st.receipt?.chain;
const v = verifyTransfer(
  { ...readTransfer(null), ok: c?.err === null, mint: c?.mint ?? null, source: c?.source ?? null, destination: c?.destination ?? null, authority: c?.authority ?? null, amount_units: c?.amount_units ?? null, decimals: c?.decimals ?? null, memo: c?.memo ?? null },
  { mint, source: prep.source, destination: treasury, authority: provider.gateway, amount_units: tetriToUnits(500, rate, decimals), decimals, memo },
);
check(`read back from the chain: ${v.checks.map((x) => `${x.name} ${x.ok ? "✓" : "✗"}`).join(", ")}`, v.ok);

// 3. refund
try {
  const r = await provider.refund(charged.providerRef, 500, wallet);
  check(`refund 5 ₾ from the treasury: ${r.status}`, r.status === "refunded");
  link("refund tx", r.explorerUrl!);
} catch (e) {
  check("refund", false, (e as Error).message);
}

// 4. over the allowance, bypassing the Gateway: the token program must refuse
const left = BigInt((await provider.walletState(user.address, true)).delegated_units);
const over = await provider.labRawTransfer(wallet, left + 1_000_000n, "solana-check:over-allowance");
check(`transfer ${formatUnits(left + 1_000_000n, decimals, symbol)} with only ${formatUnits(left, decimals, symbol)} allowed: refused on chain (${over.error?.code ?? over.state})`, over.state === "failed" && over.error?.code === "InsufficientFunds", over);
link("refused tx", over.explorer_url);

// 5. revoke
const rv = await provider.prepareRevoke("solana-check", user.address);
const revoked = await provider.submit(rv.prepare_id, "revoke", "solana-check", { transaction: await walletSign(rv.transaction) });
const after = await provider.walletState(user.address, true);
check(`allowance revoked (${revoked.state}); Gateway is delegate: ${after.gateway_is_delegate}`, revoked.state === "confirmed" && !after.gateway_is_delegate);
link("revoke tx", revoked.explorer_url);

console.log(failures ? `\n${failures} check(s) failed` : "\nall Solana devnet checks passed");
process.exit(failures ? 1 : 0);
