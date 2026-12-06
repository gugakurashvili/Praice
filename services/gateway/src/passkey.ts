// Passkeys (WebAuthn): the user signs the mandate and approves big purchases on their own device
// (Windows Hello, Face ID, Touch ID, a security key). The private key never leaves the device; the
// Gateway stores only the public key and verifies.
//
// What gets signed is bound to the data: the WebAuthn challenge is not random but the SHA-256 of
//   - the canonical JSON of the intent mandate (signing a mandate), or
//   - "approve|<approval_id>|<cart_hash>" (approving one exact signed cart).
// So an assertion can't be reused for other limits or another cart, and changing a stored mandate
// afterwards makes its proof fail (checked again before every payment).
import { createHash, randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { config } from "../../../packages/shared/src/config.ts";
import { canonicalJson } from "../../../packages/shared/src/crypto.ts";
import type { Db } from "./db.ts";

export interface PasskeyRow {
  id: string; // credential id, base64url
  user_id: string;
  public_key: string; // COSE public key, base64url
  counter: number;
  transports: string | null; // JSON array
  label: string | null;
  created_at: string;
}

/** Stored with a mandate (mandates.user_proof) or an approval (approvals.proof). */
export interface PasskeyProof {
  type: "webauthn";
  credential_id: string;
  challenge: string; // base64url(sha256(signed data))
  response: AuthenticationResponseJSON;
}

export class PasskeyError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const b64url = (buf: Uint8Array) => Buffer.from(buf).toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest();

/** The challenge a mandate signature must answer: sha256 of the intent's canonical JSON. */
export const mandateChallenge = (intent: unknown) => b64url(sha256(canonicalJson(intent)));
/** The challenge an approval must answer: binds the approval to one exact signed cart. */
export const approvalChallenge = (approvalId: string, cartHash: string) => b64url(sha256(`approve|${approvalId}|${cartHash}`));

export class PasskeyService {
  readonly rpID: string;
  readonly origin: string;
  private db: Db;
  /** Registration challenges waiting for an answer (random, single use, 5 minutes). */
  private pendingRegistrations = new Map<string, number>();

  constructor(db: Db, origin = config.gatewayUrl) {
    this.db = db;
    const url = new URL(origin);
    this.origin = url.origin;
    this.rpID = url.hostname;
  }

  list(userId = "demo-user"): Array<Omit<PasskeyRow, "public_key">> {
    return (this.db.prepare("SELECT id, user_id, counter, transports, label, created_at FROM passkeys WHERE user_id = ? ORDER BY created_at").all(userId) as any[]);
  }

  has(userId = "demo-user"): boolean {
    return this.list(userId).length > 0;
  }

  private get(id: string): PasskeyRow | undefined {
    return this.db.prepare("SELECT * FROM passkeys WHERE id = ?").get(id) as PasskeyRow | undefined;
  }

  save(cred: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] }, userId = "demo-user", label: string | null = null) {
    this.db
      .prepare("INSERT OR REPLACE INTO passkeys (id, user_id, public_key, counter, transports, label, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(cred.id, userId, b64url(cred.publicKey), cred.counter, cred.transports ? JSON.stringify(cred.transports) : null, label, new Date().toISOString());
  }

  async registrationOptions(userId = "demo-user") {
    const options = await generateRegistrationOptions({
      rpName: "Praice",
      rpID: this.rpID,
      userName: userId,
      userDisplayName: "Praice demo user",
      userID: new TextEncoder().encode(userId),
      attestationType: "none",
      excludeCredentials: this.list(userId).map((p) => ({ id: p.id, transports: p.transports ? JSON.parse(p.transports) : undefined })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      supportedAlgorithmIDs: [-7, -257], // ES256, RS256 (what Windows Hello and phones use)
    });
    const now = Date.now();
    for (const [c, exp] of this.pendingRegistrations) if (exp < now) this.pendingRegistrations.delete(c);
    this.pendingRegistrations.set(options.challenge, now + 5 * 60_000);
    return options;
  }

  async verifyRegistration(response: RegistrationResponseJSON, userId = "demo-user", label: string | null = null) {
    let used: string | null = null;
    const result = await verifyRegistrationResponse({
      response,
      expectedChallenge: (c) => {
        const exp = this.pendingRegistrations.get(c);
        if (!exp || exp < Date.now()) return false;
        used = c;
        return true;
      },
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      requireUserVerification: true,
    }).catch((e: Error) => {
      throw new PasskeyError("PASSKEY_INVALID", `passkey registration failed: ${e.message}`);
    });
    if (used) this.pendingRegistrations.delete(used);
    if (!result.verified || !result.registrationInfo) throw new PasskeyError("PASSKEY_INVALID", "passkey registration was not verified");
    const { credential } = result.registrationInfo;
    this.save({ id: credential.id, publicKey: credential.publicKey, counter: credential.counter, transports: credential.transports }, userId, label);
    return { id: credential.id };
  }

  /** Options for navigator.credentials.get() whose challenge is the hash of what is being signed. */
  async assertionOptions(challenge: string, userId = "demo-user") {
    const creds = this.list(userId);
    if (!creds.length) throw new PasskeyError("NO_PASSKEY", "no passkey is registered");
    return generateAuthenticationOptions({
      rpID: this.rpID,
      challenge: Buffer.from(challenge, "base64url"),
      allowCredentials: creds.map((p) => ({ id: p.id, transports: p.transports ? JSON.parse(p.transports) : undefined })),
      userVerification: "required",
      timeout: 120_000,
    });
  }

  /**
   * Verify an assertion over `challenge`. With `replay` (re-checking a stored proof later) the signature
   * counter is not advanced or compared, since the same assertion is being checked again on purpose.
   */
  async verify(response: AuthenticationResponseJSON, challenge: string, opts: { replay?: boolean } = {}): Promise<PasskeyProof> {
    const cred = response?.id ? this.get(response.id) : undefined;
    if (!cred) throw new PasskeyError("PASSKEY_UNKNOWN", "this passkey is not registered");
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: this.origin,
      expectedRPID: this.rpID,
      credential: {
        id: cred.id,
        publicKey: Buffer.from(cred.public_key, "base64url"),
        counter: opts.replay ? 0 : cred.counter,
        transports: cred.transports ? JSON.parse(cred.transports) : undefined,
      },
      requireUserVerification: true,
    }).catch((e: Error) => {
      throw new PasskeyError("PASSKEY_INVALID", `passkey signature is not valid: ${e.message}`);
    });
    if (!result.verified) throw new PasskeyError("PASSKEY_INVALID", "passkey signature is not valid");
    if (!opts.replay) this.db.prepare("UPDATE passkeys SET counter = ? WHERE id = ?").run(result.authenticationInfo.newCounter, cred.id);
    return { type: "webauthn", credential_id: cred.id, challenge, response };
  }
}

/** Random id for a mandate being prepared (not a secret). */
export const prepareId = () => `prp_${randomBytes(6).toString("hex")}`;
