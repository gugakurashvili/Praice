// Payment rails sit behind one interface, so the Gateway's control logic never changes
// when a rail is added (TBC today, Solana Devnet next).

export type RailStatus = "pending" | "succeeded" | "declined" | "refunded" | "partially_refunded";

/**
 * The payment provider's own record of a payment, as it answered a status request.
 * A whitelist: card tokens, signatures and payer details are never copied into it.
 */
export interface RailReceipt {
  provider: string; // "flitt"
  environment: "test" | "live";
  provider_order_id: string;
  provider_payment_id: string | null;
  status: string; // the provider's own word: approved, declined, reversed…
  amount_tetri: number | null;
  currency: string | null;
  masked_card: string | null;
  approval_code: string | null;
  rrn: string | null;
  order_time: string | null;
  cart_hash_echo: string | null; // what we sent as merchant_data with the charge: the signed cart's hash
  /** On-chain rails: what the chain recorded for the transfer (read back with getTransaction). */
  chain?: ChainReceipt;
}

/** A token transfer as the chain recorded it. Public data only. */
export interface ChainReceipt {
  cluster: "devnet";
  signature: string;
  slot: number | null;
  block_time: number | null;
  mint: string | null;
  source: string | null;
  destination: string | null;
  authority: string | null;
  amount_units: string | null;
  decimals: number | null;
  memo: string | null;
  explorer_url: string;
  err: { code: string; message: string } | null;
}

/** What a mandate stored when its wallet was linked (Solana): public keys, the allowance and the locked rate. */
export interface WalletLink {
  owner: string; // the user's wallet address
  source: string; // their token account for the test token
  allowance_units: string;
  decimals: number;
  rate: { gel_per_usd: number; num: string; den: string; source: "tbc" | "fallback"; at: string };
  approve_tx?: string;
  linked_at?: string;
}

export interface RailPayment {
  providerRef: string;
  status: RailStatus;
  resultCode: string | null;
  refundedTetri: number;
  explorerUrl?: string;
  receipt?: RailReceipt;
}

export interface ChargeRequest {
  paymentId: string; // our id, sent as merchantPaymentId for idempotency
  amountTetri: number;
  description: string;
  /** Saved-card id (TBC recId) or wallet info — whatever the rail stored when the method was linked. */
  methodRef: string;
  memo: string; // cart hash: binds the money movement to the exact signed cart
  merchantId: string;
  /** On-chain rails: the linked wallet (owner, token account, locked rate). */
  wallet?: WalletLink;
}

/** What the UI may show about the system behind a rail (live window, badges). Never secrets. */
export interface ProviderInfo {
  name: string; // "flitt" | "tbc-mock" | "tbc" | "solana"
  label: string; // shown in the UI, e.g. "TBC · Flitt test"
  host: string;
  chargePath: string;
  statusPath: string;
  refundPath: string;
  tokenName: string; // what the saved card is called by this provider (rectoken, recId)
  /** On-chain rails: public addresses the UI may show and link to. */
  chain?: { cluster: "devnet"; mint: string; gateway: string; treasury: string; decimals: number; symbol: string };
}

export interface PaymentProvider {
  readonly rail: "tbc" | "solana";
  readonly info?: ProviderInfo;
  /** Start linking a payment method (e.g. save a card). Returns a URL the user opens. */
  startLink(mandateId: string, returnUrl: string): Promise<{ linkRef: string; approvalUrl: string }>;
  /** Check a link attempt; returns the stored method reference once it succeeded. */
  checkLink(linkRef: string): Promise<{ ok: boolean; methodRef?: string; display?: string }>;
  charge(req: ChargeRequest): Promise<RailPayment>;
  /** Always ask the rail itself; never trust a callback body. */
  getStatus(providerRef: string): Promise<RailPayment>;
  refund(providerRef: string, amountTetri: number, wallet?: WalletLink): Promise<RailPayment>;
}
