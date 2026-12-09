// Key intake: a human's exchange keys arrive encrypted in the browser to one recipient each,
// with a passkey signature over the request id. Format: contracts/schemas/key_request.v2.schema.json.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { bodyHash, canonical } from "./codec.ts";

export type Recipient = "signer" | "supervisor";
export type KeyRole = "trade" | "read";
export const RECIPIENT: Record<KeyRole, Recipient> = { trade: "signer", read: "supervisor" };

export interface Envelope {
  recipient: Recipient;
  epk: string;
  iv: string;
  ct: string;
}

export interface ApiKey {
  apiKey: string;
  secret: string;
  passphrase: string;
}

export interface KeyRequestBody {
  version: 1;
  type: "key_request";
  strategy: string;
  subaccount: string;
  nonce: string;
  expires_at: string;
  envelopes: Partial<Record<KeyRole, string>>;
}

function wrapKey(shared: Buffer, epk: Buffer, recipient: Recipient): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, epk, `sunshine/key-intake/v1/${recipient}`, 32));
}

export function envelopeHash(e: Envelope): string {
  return createHash("sha256")
    .update(canonical({ ...e }))
    .digest("hex");
}

export function requestId(body: KeyRequestBody): string {
  return bodyHash({ ...body });
}

/** What the browser does; here for tests and the shared vectors. */
export function sealEnvelope(key: ApiKey, recipient: Recipient, recipientSpki: string): Envelope {
  const pub = createPublicKey({
    key: Buffer.from(recipientSpki, "base64"),
    format: "der",
    type: "spki",
  });
  const eph = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const epk = eph.publicKey.export({ format: "der", type: "spki" });
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: pub });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrapKey(shared, epk, recipient), iv);
  cipher.setAAD(Buffer.from(recipient));
  const ct = Buffer.concat([
    cipher.update(canonical({ ...key })),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    recipient,
    epk: epk.toString("base64"),
    iv: iv.toString("base64"),
    ct: ct.toString("base64"),
  };
}

export function openEnvelope(e: Envelope, own: KeyObject, recipient: Recipient): ApiKey {
  if (e.recipient !== recipient) throw new Error(`envelope is for ${e.recipient}`);
  const epk = Buffer.from(e.epk, "base64");
  const pub = createPublicKey({ key: epk, format: "der", type: "spki" });
  if (pub.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("not a P-256 key");
  const shared = diffieHellman({ privateKey: own, publicKey: pub });
  const raw = Buffer.from(e.ct, "base64");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    wrapKey(shared, epk, recipient),
    Buffer.from(e.iv, "base64"),
  );
  decipher.setAAD(Buffer.from(recipient));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const text = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
  const parsed = JSON.parse(text.toString("utf8")) as Partial<ApiKey>;
  for (const f of ["apiKey", "secret", "passphrase"] as const) {
    if (typeof parsed[f] !== "string" || parsed[f] === "") throw new Error(`missing ${f}`);
  }
  return parsed as ApiKey;
}

/** The intake private key arrives as base64 PKCS#8 DER. */
export function intakeKeyFromBase64(pkcs8: string): KeyObject {
  return createPrivateKey({ key: Buffer.from(pkcs8, "base64"), format: "der", type: "pkcs8" });
}

/** Logged and shown instead of the key: enough to tell keys apart, useless to an attacker. */
export function fingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 12);
}

export type RequestCheck = { ok: true } | { ok: false; reason: string };

/** Everything about a request but the passkey, which the caller verifies over `id`. */
export function checkRequest(
  id: string,
  body: KeyRequestBody,
  role: KeyRole,
  envelope: Envelope,
  now: Date,
): RequestCheck {
  if (body.version !== 1 || body.type !== "key_request")
    return { ok: false, reason: "not a key request" };
  if (requestId(body) !== id) return { ok: false, reason: "id does not match the body" };
  if (Date.parse(body.expires_at) <= now.getTime()) return { ok: false, reason: "expired" };
  if (body.envelopes[role] !== envelopeHash(envelope)) {
    return { ok: false, reason: "envelope does not match the signed hash" };
  }
  if (envelope.recipient !== RECIPIENT[role]) return { ok: false, reason: "wrong recipient" };
  return { ok: true };
}

export interface KeyRequestV2Body {
  version: 2;
  type: "key_request";
  strategy: string;
  subaccount: string;
  /** Hash of the approved manifest whose slots these are. */
  manifest: string;
  nonce: string;
  expires_at: string;
  envelopes: Record<string, string>;
}

/**
 * A version 2 request's share for one slot, but the passkey: the id, expiry, the envelope's
 * hash and its recipient, which must be the one the slot's permission names.
 */
export function checkRequestV2(
  id: string,
  body: KeyRequestV2Body,
  slot: { slot: string; permission: KeyRole },
  envelope: Envelope,
  now: Date,
): RequestCheck {
  if (bodyHash({ ...body }) !== id) return { ok: false, reason: "id does not match the body" };
  if (Date.parse(body.expires_at) <= now.getTime()) return { ok: false, reason: "expired" };
  if (body.envelopes[slot.slot] !== envelopeHash(envelope)) {
    return { ok: false, reason: "envelope does not match the signed hash" };
  }
  if (envelope.recipient !== RECIPIENT[slot.permission]) {
    return { ok: false, reason: "wrong recipient" };
  }
  return { ok: true };
}
