// Append-only, hash-chained audit log. Each row stores the hash of the row before it,
// so editing or removing any past row breaks every hash after it (verify() finds where).
import { EventEmitter } from "node:events";
import { hashObject } from "../../../packages/shared/src/crypto.ts";
import type { AuditActor, AuditEvent } from "../../../packages/shared/src/types.ts";
import type { Db } from "./db.ts";

const GENESIS = "0".repeat(64);
const SECRET_KEYS = /^(authorization|apikey|api_key|client_secret|access_token|password|card_number)$/i;

interface Row {
  seq: number;
  ts: string;
  mandate_id: string | null;
  actor: string;
  kind: string;
  summary: string;
  data: string;
  prev_hash: string;
  hash: string;
}

const toEvent = (r: Row): AuditEvent => ({ ...r, actor: r.actor as AuditActor, data: JSON.parse(r.data) });

export class AuditLog {
  readonly events = new EventEmitter();
  private db: Db;

  constructor(db: Db) {
    this.db = db;
    this.events.setMaxListeners(100);
  }

  append(mandateId: string | null, actor: AuditActor, kind: string, summary: string, rawData: unknown = {}): AuditEvent {
    // Hash exactly what is stored: JSON round-trip drops functions/undefined, and secrets are redacted.
    const data = JSON.parse(JSON.stringify(rawData ?? {}, (k, v) => (SECRET_KEYS.test(k) ? "[redacted]" : v))) as unknown;
    const last = this.db.prepare("SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1").get() as
      | { seq: number; hash: string }
      | undefined;
    const prev_hash = last?.hash ?? GENESIS;
    const seq = (last?.seq ?? 0) + 1;
    const ts = new Date().toISOString();
    const body = { seq, ts, mandate_id: mandateId, actor, kind, summary, data, prev_hash };
    const hash = hashObject(body);
    this.db
      .prepare("INSERT INTO audit (seq, ts, mandate_id, actor, kind, summary, data, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(seq, ts, mandateId, actor, kind, summary, JSON.stringify(data), prev_hash, hash);
    const event: AuditEvent = { ...body, hash };
    this.events.emit("event", event);
    const tag = `[audit #${seq}] ${actor}/${kind}`;
    console.log(`${tag.padEnd(42)} ${summary}`);
    return event;
  }

  list(mandateId?: string, sinceSeq = 0): AuditEvent[] {
    const rows = (mandateId
      ? this.db.prepare("SELECT * FROM audit WHERE mandate_id = ? AND seq > ? ORDER BY seq").all(mandateId, sinceSeq)
      : this.db.prepare("SELECT * FROM audit WHERE seq > ? ORDER BY seq").all(sinceSeq)) as unknown as Row[];
    return rows.map(toEvent);
  }

  /** Recompute the whole chain. Returns the first broken row, if any. */
  verify(): { ok: boolean; checked: number; broken_at?: number; reason?: string } {
    const rows = this.db.prepare("SELECT * FROM audit ORDER BY seq").all() as unknown as Row[];
    let prev = GENESIS;
    for (const r of rows) {
      if (r.prev_hash !== prev) return { ok: false, checked: r.seq - 1, broken_at: r.seq, reason: "prev_hash does not link" };
      const { hash, ...rest } = r;
      const expected = hashObject({ ...rest, data: JSON.parse(r.data) });
      if (expected !== hash) return { ok: false, checked: r.seq - 1, broken_at: r.seq, reason: "row content changed" };
      prev = hash;
    }
    return { ok: true, checked: rows.length };
  }
}
