// Hashing and signatures for items and receipts. Must match apps/engine/src/arb/items/codec.py
// byte for byte; contracts/vectors keeps the two in step.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify as verifySignature,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import canonicalize from "canonicalize";

export const GENESIS = "0".repeat(64);
// OKX accepts at most 32 alphanumerics in clOrdId, and holds it unique only among pending
// orders: once an order is filled or canceled the same id is accepted again. It is no
// idempotency key by itself, so the signer marks an order sent before the venue sees it and
// asks by clOrdId before any resend.
const CLIENT_ORDER_ID_LENGTH = 32;
// DER prefixes that wrap a raw 32-byte Ed25519 key.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export type Body = Record<string, unknown>;

export interface Sealed<B extends Body = Body> {
  id: string;
  body: B;
  signature: string;
}

export function canonical(body: Body): string {
  const text = canonicalize(body);
  if (text === undefined) throw new Error("body cannot be encoded");
  return text;
}

export function bodyHash(body: Body): string {
  return createHash("sha256").update(canonical(body), "utf8").digest("hex");
}

export function clientOrderId(itemId: string): string {
  return itemId.slice(0, CLIENT_ORDER_ID_LENGTH);
}

export function publicKeyFromHex(hex: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(hex, "hex")]),
    format: "der",
    type: "spki",
  });
}

export function privateKeyFromSeedHex(hex: string): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(hex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
}

export function seal<B extends Body>(body: B, key: KeyObject): Sealed<B> {
  const id = bodyHash(body);
  const signature = sign(null, Buffer.from(id, "hex"), key).toString("base64url");
  return { id, body, signature };
}

/** True only if the id is the body's hash and the signature over it is valid. */
export function verify(sealed: Sealed, key: KeyObject): boolean {
  let id: string;
  try {
    id = bodyHash(sealed.body);
  } catch {
    return false;
  }
  if (id !== sealed.id) return false;
  try {
    return verifySignature(
      null,
      Buffer.from(id, "hex"),
      key,
      Buffer.from(sealed.signature, "base64url"),
    );
  } catch {
    return false;
  }
}
