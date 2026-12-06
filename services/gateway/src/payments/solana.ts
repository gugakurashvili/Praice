// Solana Devnet rail. The user's own wallet (Phantom) signs ONE on-chain spending limit: an SPL `approveChecked`
// that lets the Praice Gateway move up to the mandate's budget of Praice's test token (tUSDC) from their token
// account. Every purchase the policy allows is then a `transferChecked` signed by the Gateway as delegate, with the
// signed cart's hash in a memo. Every transfer is read back from the chain and checked before the order is created.
//
// Two independent locks: the Gateway's policy, and the chain itself. A transfer above what is left of the
// allowance fails on chain (token program error InsufficientFunds) even if the Gateway's own checks were bypassed.
// Charges are sent with skipPreflight so a refused transfer still lands as a failed transaction with an Explorer link.
//
// Devnet only, test token only. The Gateway's key stays in DATA_DIR/keys; the browser only ever gets
// unsigned-by-user transactions to sign and public addresses.
import { randomUUID } from "node:crypto";
import { createNoopSigner, isAddress, isSome, type Instruction, type KeyPairSigner } from "@solana/kit";
import { getAddMemoInstruction } from "@solana-program/memo";
import {
  TOKEN_PROGRAM_ADDRESS,
  fetchMaybeToken,
  findAssociatedTokenPda,
  getApproveCheckedInstruction,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getMintToCheckedInstruction,
  getRevokeInstruction,
  getTransferCheckedInstruction,
} from "@solana-program/token";
import { config } from "../../../../packages/shared/src/config.ts";
import type { ChainReceipt, ChargeRequest, PaymentProvider, ProviderInfo, RailPayment, WalletLink } from "./provider.ts";
import {
  assertDevnet,
  buildTx,
  decodeWire,
  devnetRpc,
  fetchParsedTx,
  loadGatewaySigner,
  readSetup,
  sendAndConfirm,
  sendWire,
  signatureState,
  toAddress,
  type BuiltTx,
  type Rpc,
  type SolanaSetup,
} from "./solanaChain.ts";
import { describeTokenError, explorerTx, plainJson, readTransfer, tetriToUnits, type LockedRate } from "./solanaMath.ts";

export class SolanaError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** A transaction the Gateway built and signed as fee payer, waiting for the user's wallet signature. */
interface Prepared {
  id: string;
  kind: "link" | "revoke";
  mandateId: string;
  owner: string;
  source: string;
  allowance: bigint;
  built: BuiltTx;
  gatewaySig: string;
  created: number;
}

export interface WalletState {
  owner: string;
  source: string;
  exists: boolean;
  amount_units: string;
  delegate: string | null;
  delegated_units: string;
  gateway_is_delegate: boolean;
  checked_at: string;
}

const PREPARED_TTL_MS = 5 * 60_000;
const STATE_TTL_MS = 3_000;

export class SolanaProvider implements PaymentProvider {
  readonly rail = "solana" as const;
  readonly info: ProviderInfo;
  private prepared = new Map<string, Prepared>();
  private inflight = new Map<string, { built: BuiltTx; lastSend: number }>();
  private states = new Map<string, { at: number; value: WalletState }>();

  private rpc: Rpc;
  private gw: KeyPairSigner;
  readonly setup: SolanaSetup;

  private constructor(rpc: Rpc, gw: KeyPairSigner, setup: SolanaSetup) {
    this.rpc = rpc;
    this.gw = gw;
    this.setup = setup;
    this.info = {
      name: "solana",
      label: "Solana devnet",
      host: new URL(config.solanaRpcUrl).host,
      chargePath: "transferChecked",
      statusPath: "getTransaction",
      refundPath: "transferChecked (treasury → user)",
      tokenName: "delegate",
      chain: { cluster: "devnet", mint: setup.mint, gateway: setup.gateway, treasury: setup.treasury, decimals: setup.decimals, symbol: setup.symbol },
    };
  }

  /** Off (throws) until `npm run solana:setup` has created the key, the test token and the treasury. */
  static async create(rpcUrl = config.solanaRpcUrl): Promise<SolanaProvider> {
    const setup = readSetup();
    if (!setup) throw new Error("Solana rail is off: run `npm run solana:setup` first");
    const gw = await loadGatewaySigner(undefined, false);
    if (!gw || gw.address !== setup.gateway) throw new Error("Solana rail is off: the Gateway key does not match data/solana.json (run npm run solana:setup)");
    const rpc = devnetRpc(rpcUrl);
    await assertDevnet(rpc);
    return new SolanaProvider(rpc, gw, setup);
  }

  get gateway() {
    return this.gw.address;
  }

  async tokenAccountOf(owner: string): Promise<string> {
    if (!isAddress(owner)) throw new SolanaError("BAD_ADDRESS", "not a Solana address");
    const [ata] = await findAssociatedTokenPda({ owner: toAddress(owner), mint: toAddress(this.setup.mint), tokenProgram: TOKEN_PROGRAM_ADDRESS });
    return ata;
  }

  /** The user's token account as the chain has it now: balance, delegate and what is left of the allowance. */
  async walletState(owner: string, fresh = false): Promise<WalletState> {
    const hit = this.states.get(owner);
    if (!fresh && hit && Date.now() - hit.at < STATE_TTL_MS) return hit.value;
    const source = await this.tokenAccountOf(owner);
    const acc = await fetchMaybeToken(this.rpc, toAddress(source), { commitment: "confirmed" });
    const delegate = acc.exists && isSome(acc.data.delegate) ? acc.data.delegate.value : null;
    const value: WalletState = {
      owner,
      source,
      exists: acc.exists,
      amount_units: acc.exists ? acc.data.amount.toString() : "0",
      delegate,
      delegated_units: acc.exists && delegate ? acc.data.delegatedAmount.toString() : "0",
      gateway_is_delegate: delegate === this.gw.address,
      checked_at: new Date().toISOString(),
    };
    this.states.set(owner, { at: Date.now(), value });
    return value;
  }

  private sweep() {
    for (const [id, p] of this.prepared) if (Date.now() - p.created > PREPARED_TTL_MS) this.prepared.delete(id);
  }

  private keep(p: Omit<Prepared, "id" | "created" | "gatewaySig">): Prepared {
    this.sweep();
    const gatewaySig = decodeWire(p.built.wire).signatures[this.gw.address];
    if (!gatewaySig) throw new Error("gateway did not sign");
    const full: Prepared = { ...p, id: `sp_${randomUUID().slice(0, 12)}`, created: Date.now(), gatewaySig };
    this.prepared.set(full.id, full);
    return full;
  }

  private publicView(p: Prepared) {
    return {
      prepare_id: p.id,
      transaction: p.built.wire, // base64 wire, fee payer = Gateway (already signed); the wallet adds the owner's signature
      signature: p.built.signature,
      owner: p.owner,
      source: p.source,
      allowance_units: p.allowance.toString(),
      decimals: this.setup.decimals,
      explorer_url: explorerTx(p.built.signature),
    };
  }

  /**
   * The spending-limit transaction for a mandate: create the user's token account if needed, top it up with test
   * tokens (devnet only; Praice is the test token's mint authority), approve the Gateway as delegate for exactly
   * the budget at the locked rate, and a memo naming the mandate. The Gateway pays the fees.
   */
  async prepareLink(mandateId: string, owner: string, budgetTetri: number, rate: LockedRate) {
    const source = await this.tokenAccountOf(owner);
    const allowance = tetriToUnits(budgetTetri, rate, this.setup.decimals);
    if (allowance <= 0n) throw new SolanaError("BAD_BUDGET", "budget too small");
    const mint = toAddress(this.setup.mint);
    const ownerAddr = toAddress(owner);
    const state = await this.walletState(owner, true);
    const target = (allowance * 3n) / 2n;
    const topUp = BigInt(state.amount_units) >= target ? 0n : target - BigInt(state.amount_units);
    const ixs: Instruction[] = [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: this.gw, owner: ownerAddr, mint })];
    if (topUp > 0n) ixs.push(getMintToCheckedInstruction({ mint, token: toAddress(source), mintAuthority: this.gw, amount: topUp, decimals: this.setup.decimals }));
    ixs.push(
      getApproveCheckedInstruction({ source: toAddress(source), mint, delegate: this.gw.address, owner: createNoopSigner(ownerAddr), amount: allowance, decimals: this.setup.decimals }),
      getAddMemoInstruction({ memo: `praice:link:${mandateId}` }),
    );
    const built = await buildTx(this.rpc, this.gw, ixs);
    const p = this.keep({ kind: "link", mandateId, owner, source, allowance, built });
    return { ...this.publicView(p), top_up_units: topUp.toString() };
  }

  /** Take the allowance back: an SPL `revoke` signed by the owner (the Gateway pays the fee). */
  async prepareRevoke(mandateId: string, owner: string) {
    const source = await this.tokenAccountOf(owner);
    const built = await buildTx(this.rpc, this.gw, [
      getRevokeInstruction({ source: toAddress(source), owner: createNoopSigner(toAddress(owner)) }),
      getAddMemoInstruction({ memo: `praice:revoke:${mandateId}` }),
    ]);
    return this.publicView(this.keep({ kind: "revoke", mandateId, owner, source, allowance: 0n, built }));
  }

  /**
   * The wallet signed. Accepts either the signed transaction (we send it) or, when the wallet sent it itself, just
   * its signature. A signed transaction must carry exactly the message we prepared and our own signature unchanged.
   */
  async submit(prepareId: string, kind: Prepared["kind"], mandateId: string, body: { transaction?: string; signature?: string }) {
    const p = this.prepared.get(prepareId);
    if (!p || p.kind !== kind || p.mandateId !== mandateId) throw new SolanaError("PREPARE_NOT_FOUND", "this signing request expired; prepare it again");
    if (body.transaction) {
      if (typeof body.transaction !== "string" || body.transaction.length > 4000) throw new SolanaError("BAD_TX", "bad transaction");
      const got = decodeWire(body.transaction);
      if (got.messageB64 !== p.built.messageB64) throw new SolanaError("TX_CHANGED", "the wallet returned a different transaction than the one prepared");
      if (got.signatures[this.gw.address] !== p.gatewaySig) throw new SolanaError("TX_CHANGED", "the Gateway's signature was changed");
      if (!got.signatures[p.owner]) throw new SolanaError("NOT_SIGNED", "the wallet did not sign");
      try {
        await sendWire(this.rpc, body.transaction, false);
      } catch (e) {
        // The RPC's reason sits in the error's cause/context ("Transaction simulation failed" on top). A wallet that
        // took longer than a blockhash lives (~60–90 s, e.g. behind its warning screens) must get a fresh request.
        const detail = JSON.stringify(plainJson({ m: (e as Error).message, c: (e as { cause?: unknown }).cause, x: (e as { context?: unknown }).context })) ?? "";
        const height = await this.rpc.getBlockHeight({ commitment: "confirmed" }).send().catch(() => 0n);
        if (/blockhash/i.test(detail) || height > p.built.lastValidBlockHeight) throw new SolanaError("EXPIRED", "the signing request expired; prepare it again");
        const custom = /"Custom":(\d+)/.exec(detail);
        throw new SolanaError("SEND_FAILED", custom ? describeTokenError({ InstructionError: [0, { Custom: Number(custom[1]) }] }).message : String((e as Error).message).slice(0, 200));
      }
    } else if (body.signature !== p.built.signature) {
      throw new SolanaError("BAD_SIGNATURE", "signature does not belong to the prepared transaction");
    }
    this.prepared.delete(prepareId);
    const deadline = Date.now() + 45_000;
    let st = await signatureState(this.rpc, p.built.signature, p.built.lastValidBlockHeight);
    while (st.state === "pending" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      st = await signatureState(this.rpc, p.built.signature, p.built.lastValidBlockHeight);
    }
    this.states.delete(p.owner);
    return {
      signature: p.built.signature,
      explorer_url: explorerTx(p.built.signature),
      state: st.state,
      error: st.state === "failed" ? describeTokenError(st.err) : st.state === "expired" ? { code: "EXPIRED", message: "the transaction did not reach the chain in time" } : null,
      owner: p.owner,
      source: p.source,
      allowance_units: p.allowance.toString(),
    };
  }

  // ------------------------------------------------------------ PaymentProvider
  async startLink(): Promise<{ linkRef: string; approvalUrl: string }> {
    throw new SolanaError("USE_WALLET", "the Solana rail links a wallet in the browser (Phantom), not through a bank page");
  }

  /** linkRef = "owner:allowanceUnits". Linked once the chain shows the Gateway as delegate for at least the allowance. */
  async checkLink(linkRef: string): Promise<{ ok: boolean; methodRef?: string; display?: string }> {
    const [owner, allowance] = linkRef.split(":");
    if (!owner || !allowance || !/^\d+$/.test(allowance)) return { ok: false };
    const s = await this.walletState(owner, true);
    const ok = s.gateway_is_delegate && BigInt(s.delegated_units) >= BigInt(allowance);
    return ok ? { ok, methodRef: owner, display: `${owner.slice(0, 4)}…${owner.slice(-4)}` } : { ok: false };
  }

  async charge(req: ChargeRequest): Promise<RailPayment> {
    const w = req.wallet;
    if (!w) throw new SolanaError("NO_WALLET", "no wallet linked to this mandate");
    const units = tetriToUnits(req.amountTetri, w.rate, this.setup.decimals);
    const built = await buildTx(this.rpc, this.gw, [
      getTransferCheckedInstruction({
        source: toAddress(w.source),
        mint: toAddress(this.setup.mint),
        destination: toAddress(this.setup.treasury),
        authority: this.gw,
        amount: units,
        decimals: this.setup.decimals,
      }),
      getAddMemoInstruction({ memo: req.memo }),
    ]);
    // skipPreflight: a transfer the chain refuses still lands as a failed transaction, so it can be shown.
    await sendWire(this.rpc, built.wire, true);
    this.inflight.set(built.signature, { built, lastSend: Date.now() });
    this.states.delete(w.owner);
    return { providerRef: built.signature, status: "pending", resultCode: null, refundedTetri: 0, explorerUrl: explorerTx(built.signature) };
  }

  /** Ask the chain. Success needs a confirmed transferChecked of our mint into our treasury with the Gateway as signer. */
  async getStatus(signature: string): Promise<RailPayment> {
    const fl = this.inflight.get(signature);
    const st = await signatureState(this.rpc, signature, fl?.built.lastValidBlockHeight);
    const base = { providerRef: signature, refundedTetri: 0, explorerUrl: explorerTx(signature) };
    if (st.state === "pending") {
      if (fl && Date.now() - fl.lastSend > 2000) {
        fl.lastSend = Date.now();
        await sendWire(this.rpc, fl.built.wire, true).catch(() => {});
      }
      return { ...base, status: "pending", resultCode: null };
    }
    if (st.state === "expired") {
      this.inflight.delete(signature);
      return { ...base, status: "declined", resultCode: "BlockhashExpired" };
    }
    const tx = await fetchParsedTx(this.rpc, signature);
    if (!tx) return { ...base, status: "pending", resultCode: null };
    this.inflight.delete(signature);
    const found = readTransfer(tx);
    const err = found.ok ? null : describeTokenError(found.err);
    const chain: ChainReceipt = { cluster: "devnet", signature, slot: found.slot, block_time: found.block_time, mint: found.mint, source: found.source, destination: found.destination, authority: found.authority, amount_units: found.amount_units, decimals: found.decimals, memo: found.memo, explorer_url: explorerTx(signature), err };
    const ours = found.mint === this.setup.mint && found.destination === this.setup.treasury && found.authority === this.gw.address;
    const status = found.ok && ours ? "succeeded" : "declined";
    return {
      ...base,
      status,
      resultCode: found.ok ? (ours ? "confirmed" : "UnexpectedTransfer") : (err?.code ?? "failed"),
      receipt: {
        provider: "solana",
        environment: "test",
        provider_order_id: signature,
        provider_payment_id: signature,
        status: found.ok ? "confirmed" : "failed",
        amount_tetri: null,
        currency: this.setup.symbol,
        masked_card: null,
        approval_code: null,
        rrn: null,
        order_time: found.block_time ? new Date(found.block_time * 1000).toISOString() : null,
        cart_hash_echo: found.memo,
        chain,
      },
    };
  }

  /** Treasury → the user's token account, at the mandate's locked rate (never more than was charged). */
  async refund(signature: string, amountTetri: number, wallet?: WalletLink): Promise<RailPayment> {
    if (!wallet) throw new SolanaError("NO_WALLET", "no wallet linked to this mandate");
    const tx = await fetchParsedTx(this.rpc, signature);
    const found = readTransfer(tx);
    if (!found.ok || found.source !== wallet.source || !found.amount_units) throw new SolanaError("NOT_REFUNDABLE", "the original transfer is not on chain");
    const charged = BigInt(found.amount_units);
    let units = tetriToUnits(amountTetri, wallet.rate, this.setup.decimals);
    if (units > charged) units = charged;
    const built = await buildTx(this.rpc, this.gw, [
      getTransferCheckedInstruction({
        source: toAddress(this.setup.treasury),
        mint: toAddress(this.setup.mint),
        destination: toAddress(wallet.source),
        authority: this.gw,
        amount: units,
        decimals: this.setup.decimals,
      }),
      getAddMemoInstruction({ memo: `refund:${found.memo ?? signature}` }),
    ]);
    const res = await sendAndConfirm(this.rpc, built, { timeoutMs: 45_000 });
    if (res.state !== "confirmed") throw new SolanaError("REFUND_FAILED", `refund ${res.state}: ${explorerTx(built.signature)}`);
    this.states.delete(wallet.owner);
    return { providerRef: built.signature, status: "refunded", resultCode: "confirmed", refundedTetri: amountTetri, explorerUrl: explorerTx(built.signature) };
  }

  // ------------------------------------------------------------ dev lab
  /** Dev only: a transfer of `units` regardless of the Gateway's budget (to show that the chain itself refuses). */
  async labRawTransfer(wallet: WalletLink, units: bigint, memo: string) {
    const built = await buildTx(this.rpc, this.gw, [
      getTransferCheckedInstruction({ source: toAddress(wallet.source), mint: toAddress(this.setup.mint), destination: toAddress(this.setup.treasury), authority: this.gw, amount: units, decimals: this.setup.decimals }),
      getAddMemoInstruction({ memo }),
    ]);
    const res = await sendAndConfirm(this.rpc, built, { skipPreflight: true, timeoutMs: 45_000 });
    this.states.delete(wallet.owner);
    return { signature: built.signature, explorer_url: explorerTx(built.signature), state: res.state, error: res.state === "failed" ? describeTokenError(res.err) : null };
  }
}
