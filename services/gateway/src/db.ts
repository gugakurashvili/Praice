// SQLite storage for the Gateway (built into Node 24: node:sqlite). One file, no server.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR } from "../../../packages/shared/src/config.ts";

export function openDb(file = resolve(DATA_DIR, "gateway.sqlite")): DatabaseSync {
  if (file !== ":memory:") mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS mandates (
      id TEXT PRIMARY KEY,
      jws TEXT NOT NULL,
      json TEXT NOT NULL,
      status TEXT NOT NULL,            -- awaiting_payment_method | active | revoked
      rec_id TEXT, card_mask TEXT, link_ref TEXT,
      wallet_json TEXT,                -- Solana: user wallet / delegate info
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS carts (
      id TEXT PRIMARY KEY,             -- merchant checkout_id
      mandate_id TEXT NOT NULL,
      run_id TEXT,
      merchant_id TEXT NOT NULL,
      jws TEXT NOT NULL,
      json TEXT NOT NULL,
      cart_hash TEXT NOT NULL,
      status TEXT NOT NULL,            -- proposed | denied | awaiting_approval | rejected | paying | paid | payment_failed
      decision_json TEXT,
      justification TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      mandate_id TEXT NOT NULL,
      cart_id TEXT NOT NULL,
      reasons_json TEXT NOT NULL,
      justification TEXT,
      status TEXT NOT NULL,            -- pending | approved | rejected
      decided_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      mandate_id TEXT NOT NULL,
      cart_id TEXT NOT NULL,
      rail TEXT NOT NULL,
      provider_ref TEXT,
      amount_tetri INTEGER NOT NULL,
      refunded_tetri INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,            -- pending | succeeded | declined | refunded | error
      result_code TEXT,
      explorer_url TEXT,
      payment_mandate_jws TEXT NOT NULL,
      order_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_live_payment_per_cart
      ON payments(cart_id) WHERE status IN ('pending', 'succeeded', 'refunded');
    CREATE TABLE IF NOT EXISTS seen_prices (
      mandate_id TEXT NOT NULL, merchant_id TEXT NOT NULL, product_id TEXT NOT NULL,
      price_tetri INTEGER NOT NULL, category TEXT NOT NULL,
      PRIMARY KEY (mandate_id, merchant_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS watches (
      id TEXT PRIMARY KEY,
      mandate_id TEXT NOT NULL,
      shop_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      max_price_tetri INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      status TEXT NOT NULL,            -- active | triggered | done | cancelled | failed
      last_price_tetri INTEGER,
      last_checked_at TEXT,
      result TEXT,
      created_at TEXT NOT NULL,
      triggered_at TEXT
    );
    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY,             -- WebAuthn credential id (base64url)
      user_id TEXT NOT NULL,
      public_key TEXT NOT NULL,        -- COSE public key (base64url); the private key stays on the device
      counter INTEGER NOT NULL,
      transports TEXT,
      label TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      mandate_id TEXT,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      data TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL
    );
    -- The audit log is append-only: the database itself refuses edits and deletes.
    CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  `);
  // Columns added after the first release (ignored when they already exist).
  for (const sql of [
    "ALTER TABLE mandates ADD COLUMN user_proof TEXT",      // passkey assertion over the intent (JSON)
    "ALTER TABLE mandates ADD COLUMN telegram_chat_id TEXT",
    "ALTER TABLE approvals ADD COLUMN approved_with TEXT", // passkey | click | telegram
    "ALTER TABLE approvals ADD COLUMN proof TEXT",         // passkey assertion over approve|id|cart_hash (JSON)
  ]) {
    try {
      db.exec(sql);
    } catch {
      /* column exists */
    }
  }
  return db;
}

export type Db = DatabaseSync;
