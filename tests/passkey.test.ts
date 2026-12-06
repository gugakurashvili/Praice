// Passkey signing, tested with a software authenticator (a P-256 key in the test plays Windows Hello).
// Checks that the signature is bound to exactly what was signed: the mandate's limits, or one approval + cart.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { describe, expect, it } from "vitest";
import { loadOrCreateKey } from "../packages/shared/src/crypto.ts";
import { AuditLog } from "../services/gateway/src/audit.ts";
import { Gateway } from "../services/gateway/src/core.ts";
import { openDb } from "../services/gateway/src/db.ts";
import { approvalChallenge, mandateChallenge, PasskeyService } from "../services/gateway/src/passkey.ts";

const ORIGIN = "http://localhost:4000";
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
const b64u = (b: Buffer) => b.toString("base64url");

/** A minimal platform authenticator: one ES256 credential, user verified, counter increasing. */
class SoftAuthenticator {
  id = b64u(Buffer.from("soft-credential-1"));
  counter = 0;
  private key: KeyObject;
  cose: Uint8Array;
  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    // COSE_Key: kty EC2 (2), alg ES256 (-7), crv P-256 (1), x, y
    this.cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
  }
  assert(challenge: string, opts: { origin?: string; rpId?: string; counter?: number } = {}) {
    const counter = opts.counter ?? ++this.counter;
    const authData = Buffer.concat([sha256(opts.rpId ?? "localhost"), Buffer.from([0x05]), Buffer.from([counter >>> 24, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255])]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: opts.origin ?? ORIGIN, crossOrigin: false }));
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientData)]), this.key);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key" as const,
      clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature) },
    };
  }
}

function setup() {
  const db = openDb(":memory:");
  const passkeys = new PasskeyService(db, ORIGIN);
  const device = new SoftAuthenticator();
  passkeys.save({ id: device.id, publicKey: device.cose, counter: 0 });
  return { db, passkeys, device };
}

const intent = { type: "intent_mandate", mandate_id: "mnd_test", budget_tetri: 30000, auto_approve_limit_tetri: 12000, allowed_merchants: ["voltshop"] };

describe("passkey signing", () => {
  it("accepts a signature over the intent's hash and advances the counter", async () => {
    const { passkeys, device, db } = setup();
    const challenge = mandateChallenge(intent);
    const proof = await passkeys.verify(device.assert(challenge), challenge);
    expect(proof.credential_id).toBe(device.id);
    expect((db.prepare("SELECT counter FROM passkeys").get() as { counter: number }).counter).toBe(1);
  });

  it("rejects a signature made for different limits", async () => {
    const { passkeys, device } = setup();
    const signedFor = mandateChallenge(intent);
    const tampered = mandateChallenge({ ...intent, budget_tetri: 300000 });
    expect(tampered).not.toBe(signedFor);
    await expect(passkeys.verify(device.assert(signedFor), tampered)).rejects.toThrow(/challenge/i);
  });

  it("rejects a replayed assertion, a wrong origin and an unknown passkey", async () => {
    const { passkeys, device } = setup();
    const challenge = mandateChallenge(intent);
    const first = device.assert(challenge);
    await passkeys.verify(first, challenge);
    await expect(passkeys.verify(first, challenge)).rejects.toThrow(/counter/i);
    await expect(passkeys.verify(device.assert(challenge, { origin: "https://evil.example" }), challenge)).rejects.toThrow(/origin/i);
    await expect(passkeys.verify({ ...device.assert(challenge), id: "bm9wZQ" }, challenge)).rejects.toThrow(/not registered/);
    // Re-checking a stored proof later on purpose (before a payment) is allowed.
    await expect(passkeys.verify(first, challenge, { replay: true })).resolves.toBeTruthy();
  });

  it("binds an approval to one approval id and cart hash", async () => {
    const { passkeys, device } = setup();
    const ok = approvalChallenge("apr_1", "hash-a");
    expect(approvalChallenge("apr_1", "hash-b")).not.toBe(ok);
    expect(approvalChallenge("apr_2", "hash-a")).not.toBe(ok);
    await expect(passkeys.verify(device.assert(ok), approvalChallenge("apr_1", "hash-b"))).rejects.toThrow();
  });

  it("blocks payment when a stored mandate no longer matches its passkey signature", async () => {
    const { db, passkeys, device } = setup();
    const dir = mkdtempSync(join(tmpdir(), "mandate-pk-"));
    const gw = new Gateway({ db, audit: new AuditLog(db), key: await loadOrCreateKey(join(dir, "g.json"), "g"), userKey: await loadOrCreateKey(join(dir, "u.json"), "u"), providers: [], passkeys });
    const built = gw.buildIntent({
      description: "test",
      budget_tetri: 30000,
      auto_approve_limit_tetri: 12000,
      allowed_categories: ["laptop_bags"],
      allowed_merchants: ["voltshop"],
      max_quantity_per_item: 2,
      payment_method: "tbc",
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const { signed_with } = await gw.createMandateWithPasskey(built, device.assert(mandateChallenge(built)));
    expect(signed_with).toBe("passkey");
    expect(await gw.mandateProofValid(gw.getMandate(built.mandate_id))).toBe(true);

    // Someone with database access raises the budget after the user signed.
    db.prepare("UPDATE mandates SET json = ? WHERE id = ?").run(JSON.stringify({ ...built, budget_tetri: 9_999_900 }), built.mandate_id);
    expect(await gw.mandateProofValid(gw.getMandate(built.mandate_id))).toBe(false);
  });
});
