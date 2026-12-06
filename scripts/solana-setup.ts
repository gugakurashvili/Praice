// One-time setup of the Solana Devnet rail:
//   npm run solana:setup
// 1. creates the Gateway's devnet key (DATA_DIR/keys/solana-gateway.json) and prints its PUBLIC address
// 2. checks it has devnet SOL for fees; tries an airdrop, otherwise says how to fund it at faucet.solana.com
// 3. creates Praice's own test token ("Praice test USDC", tUSDC, 6 decimals; the Gateway is mint authority)
//    and the Gateway's treasury token account
// 4. writes DATA_DIR/solana.json (public facts only). Safe to re-run; recreates the token if devnet was reset.
// Devnet only. Never prints the key.
import { generateKeyPairSigner, lamports } from "@solana/kit";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  TOKEN_PROGRAM_ADDRESS,
  fetchMaybeMint,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getInitializeMint2Instruction,
  getMintSize,
} from "@solana-program/token";
import { config } from "../packages/shared/src/config.ts";
import { assertDevnet, buildTx, devnetRpc, loadGatewaySigner, readSetup, sendAndConfirm, SETUP_PATH, toAddress, writeSetup } from "../services/gateway/src/payments/solanaChain.ts";
import { explorerAddress, explorerTx, TOKEN_SYMBOL } from "../services/gateway/src/payments/solanaMath.ts";

const DECIMALS = 6;
const MIN_SOL = 0.05;
const rpc = devnetRpc(config.solanaRpcUrl);
await assertDevnet(rpc);
const gw = (await loadGatewaySigner())!;
console.log("Praice · Solana Devnet setup");
console.log(`  RPC       ${new URL(config.solanaRpcUrl).host} (devnet ✓)`);
console.log(`  Gateway   ${gw.address}`);
console.log(`            ${explorerAddress(gw.address)}`);

const balance = async () => Number((await rpc.getBalance(gw.address, { commitment: "confirmed" }).send()).value) / 1e9;
let sol = await balance();
console.log(`  balance   ${sol.toFixed(4)} SOL (devnet)`);
if (sol < MIN_SOL) {
  console.log("\n  Not enough devnet SOL for fees. Trying an airdrop…");
  try {
    const sig = await rpc.requestAirdrop(gw.address, lamports(1_000_000_000n), { commitment: "confirmed" }).send();
    for (let i = 0; i < 30 && (await balance()) < MIN_SOL; i++) await new Promise((r) => setTimeout(r, 1000));
    sol = await balance();
    console.log(`  airdrop ${sol >= MIN_SOL ? "✅" : "…sent, not landed yet"} ${explorerTx(sig)}`);
  } catch (e) {
    console.log(`  airdrop refused (${String((e as Error).message).slice(0, 80)})`);
  }
}
if (sol < MIN_SOL) {
  console.log(`
  Fund the Gateway once with devnet SOL (free test money, no real value):
    1. open https://faucet.solana.com
    2. paste the address   ${gw.address}
    3. choose Devnet and 1 SOL, confirm
  then run  npm run solana:setup  again.`);
  process.exit(2);
}

// Reuse the token if it still exists on devnet (devnet is reset now and then).
const prev = readSetup();
if (prev && prev.gateway === gw.address) {
  const mint = await fetchMaybeMint(rpc, toAddress(prev.mint));
  if (mint.exists) {
    console.log(`\n✅ already set up: ${TOKEN_SYMBOL} mint ${prev.mint}\n   treasury ${prev.treasury}\n   ${SETUP_PATH}`);
    process.exit(0);
  }
  console.log("\n  the saved test token is gone from devnet (reset?) — creating a new one");
}

const mint = await generateKeyPairSigner();
const space = BigInt(getMintSize());
const rent = await rpc.getMinimumBalanceForRentExemption(space).send();
const [treasury] = await findAssociatedTokenPda({ owner: gw.address, mint: mint.address, tokenProgram: TOKEN_PROGRAM_ADDRESS });
const built = await buildTx(rpc, gw, [
  getCreateAccountInstruction({ payer: gw, newAccount: mint, lamports: rent, space, programAddress: TOKEN_PROGRAM_ADDRESS }),
  getInitializeMint2Instruction({ mint: mint.address, decimals: DECIMALS, mintAuthority: gw.address, freezeAuthority: null }),
  await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: gw, owner: gw.address, mint: mint.address }),
]);
const res = await sendAndConfirm(rpc, built);
if (res.state !== "confirmed") {
  console.error(`❌ creating the test token failed: ${res.state} ${"err" in res ? JSON.stringify(res.err) : ""}\n   ${explorerTx(built.signature)}`);
  process.exit(1);
}
writeSetup({
  cluster: "devnet",
  mint: mint.address,
  decimals: DECIMALS,
  symbol: TOKEN_SYMBOL,
  gateway: gw.address,
  treasury,
  created_at: new Date().toISOString(),
  mint_tx: built.signature,
});
console.log(`\n✅ ${TOKEN_SYMBOL} (Praice test USDC, ${DECIMALS} decimals) created`);
console.log(`   mint      ${mint.address}\n             ${explorerAddress(mint.address)}`);
console.log(`   treasury  ${treasury}`);
console.log(`   tx        ${explorerTx(built.signature)}`);
console.log(`   saved     ${SETUP_PATH}\n\nRestart the services (npm run dev) to turn the Solana rail on.`);
