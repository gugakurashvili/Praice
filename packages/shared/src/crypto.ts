// Canonical JSON, hashing and ES256 JWS helpers shared by every service.
// Mandates (intent, cart, payment) are compact JWS strings so any party can
// verify who issued them without trusting the transport.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  CompactSign,
  compactVerify,
  exportJWK,
  generateKeyPair,
  importJWK,
  decodeProtectedHeader,
  type JWK,
  type CryptoKey,
} from "jose";

/** Deterministic JSON: object keys sorted recursively, so equal data hashes equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function hashObject(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}

/**
 * Load an ES256 key pair from disk, or create and save one.
 * Demo-grade key storage: production would keep keys in an HSM/KMS or on the user's device.
 */
export async function loadOrCreateKey(path: string, kid: string): Promise<SigningKey> {
  if (existsSync(path)) {
    const stored = JSON.parse(readFileSync(path, "utf8")) as { privateJwk: JWK; publicJwk: JWK };
    const privateKey = (await importJWK(stored.privateJwk, "ES256")) as CryptoKey;
    return { kid, privateKey, publicJwk: { ...stored.publicJwk, kid, alg: "ES256", use: "sig" } };
  }
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = await exportJWK(privateKey);
  const publicJwk = await exportJWK(publicKey);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ privateJwk, publicJwk }, null, 2));
  return { kid, privateKey, publicJwk: { ...publicJwk, kid, alg: "ES256", use: "sig" } };
}

export async function signJws(payload: unknown, key: SigningKey, typ: string): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(payload));
  return new CompactSign(bytes).setProtectedHeader({ alg: "ES256", kid: key.kid, typ }).sign(key.privateKey);
}

export class JwsError extends Error {}

/** Verify a compact JWS against a public JWK; checks `typ` so one mandate type cannot pose as another. */
export async function verifyJws<T>(jws: string, publicJwk: JWK, expectedTyp: string): Promise<T> {
  const header = decodeProtectedHeader(jws);
  if (header.typ !== expectedTyp) throw new JwsError(`unexpected JWS typ ${header.typ}, wanted ${expectedTyp}`);
  if (header.kid !== publicJwk.kid) throw new JwsError(`JWS kid ${header.kid} does not match key ${publicJwk.kid}`);
  const key = await importJWK(publicJwk, "ES256");
  try {
    const { payload } = await compactVerify(jws, key);
    return JSON.parse(new TextDecoder().decode(payload)) as T;
  } catch {
    throw new JwsError("JWS signature is not valid");
  }
}

/** Read the payload without verifying. Only for display; never for decisions. */
export function peekJws<T>(jws: string): T {
  const part = jws.split(".")[1] ?? "";
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as T;
}
