// Shared Solana Devnet plumbing for the setup script, the provider and the check script: the Gateway's key,
// the setup file, building and sending transactions, waiting for them, reading them back.
// The cluster is fixed to devnet: there is no mainnet code path. The key file never leaves DATA_DIR/keys.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import {
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import { DATA_DIR } from "../../../../packages/shared/src/config.ts";
import { plainJson } from "./solanaMath.ts";

export const KEY_PATH = resolve(DATA_DIR, "keys", "solana-gateway.json");
export const SETUP_PATH = resolve(DATA_DIR, "solana.json");
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

/** Public facts about the rail, written by `npm run solana:setup`. No secrets. */
export interface SolanaSetup {
  cluster: "devnet";
  mint: string;
  decimals: number;
  symbol: string;
  gateway: string; // delegate, fee payer, mint authority, treasury owner
  treasury: string; // the gateway's token account for the test token
  created_at: string;
  mint_tx?: string;
}

export function readSetup(path = SETUP_PATH): SolanaSetup | null {
  if (!existsSync(path)) return null;
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as SolanaSetup;
    return s.cluster === "devnet" && s.mint && s.gateway && s.treasury ? s : null;
  } catch {
    return null;
  }
}

export function writeSetup(s: SolanaSetup, path = SETUP_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(s, null, 2) + "\n");
}

/**
 * The Gateway's Ed25519 key in the Solana CLI format (a JSON array of 64 bytes: seed + public key).
 * Created with node:crypto the first time. Returns null if `create` is false and there is no key yet.
 */
export async function loadGatewaySigner(path = KEY_PATH, create = true): Promise<KeyPairSigner | null> {
  if (!existsSync(path)) {
    if (!create) return null;
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = publicKey.export({ format: "jwk" });
    const priv = privateKey.export({ format: "jwk" });
    const bytes = [...Buffer.from(String(priv.d), "base64url"), ...Buffer.from(String(pub.x), "base64url")];
    if (bytes.length !== 64) throw new Error("unexpected Ed25519 key size");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(bytes), { mode: 0o600 });
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as number[];
  if (!Array.isArray(raw) || raw.length !== 64) throw new Error("bad Solana key file");
  return createKeyPairSignerFromBytes(Uint8Array.from(raw));
}

export type Rpc = ReturnType<typeof createSolanaRpc>;

export function devnetRpc(url: string): Rpc {
  return createSolanaRpc(url);
}

/** Refuse to run against anything but devnet (a wrong SOLANA_RPC_URL must not touch mainnet). */
export async function assertDevnet(rpc: Rpc) {
  const g = await rpc.getGenesisHash().send();
  if (g !== DEVNET_GENESIS) throw new Error(`SOLANA_RPC_URL is not Solana Devnet (genesis ${g}); Praice runs on devnet only`);
}

export interface BuiltTx {
  wire: string; // base64 wire transaction (signed by every KeyPairSigner given)
  signature: string; // the fee payer's signature = the transaction id
  messageB64: string;
  lastValidBlockHeight: bigint;
}

/** Build a v0 transaction, fee payer = `feePayer`, signed by every real signer (no-op signers are left for the wallet). */
export async function buildTx(rpc: Rpc, feePayer: TransactionSigner, instructions: Instruction[]): Promise<BuiltTx> {
  const { value: latest } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const tx = await partiallySignTransactionMessageWithSigners(message);
  return {
    wire: getBase64EncodedWireTransaction(tx),
    signature: getSignatureFromTransaction(tx),
    messageB64: Buffer.from(tx.messageBytes).toString("base64"),
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}

/** Decode a base64 wire transaction into its message bytes and signatures (base58), for checks. */
export function decodeWire(wire: string): { messageB64: string; signatures: Record<string, string | null> } {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const b58 = getBase58Decoder();
  const signatures: Record<string, string | null> = {};
  for (const [addr, sig] of Object.entries(tx.signatures)) signatures[addr] = sig ? b58.decode(sig) : null;
  return { messageB64: Buffer.from(tx.messageBytes).toString("base64"), signatures };
}

export async function sendWire(rpc: Rpc, wire: string, skipPreflight = false): Promise<string> {
  // `wire` is a base64 wire transaction; kit brands it, so cast at this one boundary.
  return rpc
    .sendTransaction(wire as Parameters<Rpc["sendTransaction"]>[0], { encoding: "base64", skipPreflight, preflightCommitment: "confirmed", maxRetries: 0n })
    .send();
}

export type TxOutcome = { state: "confirmed"; err: null } | { state: "failed"; err: unknown } | { state: "pending" } | { state: "expired" };

/** One look at a signature: confirmed, failed on chain, still pending, or expired (blockhash too old and not landed). */
export async function signatureState(rpc: Rpc, sig: string, lastValidBlockHeight?: bigint): Promise<TxOutcome> {
  const { value } = await rpc.getSignatureStatuses([sig as Signature], { searchTransactionHistory: true }).send();
  const st = value[0];
  if (st) {
    if (st.err) return { state: "failed", err: plainJson(st.err) };
    if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return { state: "confirmed", err: null };
    return { state: "pending" };
  }
  if (lastValidBlockHeight !== undefined) {
    const h = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
    if (h > lastValidBlockHeight) return { state: "expired" };
  }
  return { state: "pending" };
}

/** Send and wait (re-sending every 2 s while the blockhash is valid). */
export async function sendAndConfirm(rpc: Rpc, built: BuiltTx, opts: { skipPreflight?: boolean; timeoutMs?: number } = {}): Promise<TxOutcome> {
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  await sendWire(rpc, built.wire, opts.skipPreflight ?? false);
  let lastSend = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const s = await signatureState(rpc, built.signature, built.lastValidBlockHeight);
    if (s.state !== "pending") return s;
    if (Date.now() - lastSend > 2000) {
      await sendWire(rpc, built.wire, true).catch(() => {});
      lastSend = Date.now();
    }
  }
  return { state: "pending" };
}

/** The transaction as the chain recorded it (jsonParsed), or null if it is not there (yet). */
export async function fetchParsedTx(rpc: Rpc, sig: string): Promise<unknown | null> {
  return (await rpc
    .getTransaction(sig as Signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" })
    .send()) as unknown;
}

export const toAddress = (s: string): Address => address(s);
