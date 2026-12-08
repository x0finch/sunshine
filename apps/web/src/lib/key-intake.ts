// Seals exchange keys in the browser, one envelope per recipient, so the web server only ever
// handles ciphertext. Format: contracts/schemas/key_request.schema.json.
import canonicalize from "canonicalize";
import { itemHash } from "./item-hash";

export type Recipient = "signer" | "supervisor";
export type Role = "trade" | "read";
export const RECIPIENT: Record<Role, Recipient> = { trade: "signer", read: "supervisor" };

export interface ApiKey {
  apiKey: string;
  secret: string;
  passphrase: string;
}

export interface Envelope {
  recipient: Recipient;
  epk: string;
  iv: string;
  ct: string;
}

function b64(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function unb64(text: string): Uint8Array<ArrayBuffer> {
  const normal = text.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(normal), (c) => c.charCodeAt(0));
}

function encode(value: Record<string, unknown>): Uint8Array<ArrayBuffer> {
  const text = canonicalize(value);
  if (text === undefined) throw new Error("cannot encode");
  return new TextEncoder().encode(text);
}

export async function sealEnvelope(
  key: ApiKey,
  recipient: Recipient,
  recipientSpki: string,
): Promise<Envelope> {
  const subtle = crypto.subtle;
  const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;
  const peer = await subtle.importKey("spki", unb64(recipientSpki), ecdh, false, []);
  const eph = await subtle.generateKey(ecdh, true, ["deriveBits"]);
  const epk = new Uint8Array(await subtle.exportKey("spki", eph.publicKey));
  const shared = await subtle.deriveBits({ name: "ECDH", public: peer }, eph.privateKey, 256);
  const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const wrap = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: epk,
      info: new TextEncoder().encode(`sunshine/key-intake/v1/${recipient}`),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(recipient) },
    wrap,
    encode({ ...key }),
  );
  return { recipient, epk: b64(epk), iv: b64(iv), ct: b64(ct) };
}

/** Shown beside the form, so the human can compare it with the value recorded at setup. */
export async function keyFingerprint(spki: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", unb64(spki));
  return [...new Uint8Array(digest)]
    .slice(0, 6)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface KeyRequest {
  id: string;
  body: {
    version: 1;
    type: "key_request";
    strategy: string;
    subaccount: string;
    nonce: string;
    expires_at: string;
    envelopes: Partial<Record<Role, string>>;
  };
  envelopes: Partial<Record<Role, Envelope>>;
}

export async function buildRequest(
  strategy: string,
  subaccount: string,
  keys: Partial<Record<Role, ApiKey>>,
  recipients: Record<Recipient, string>,
  now = new Date(),
): Promise<KeyRequest> {
  const envelopes: Partial<Record<Role, Envelope>> = {};
  const hashes: Partial<Record<Role, string>> = {};
  for (const role of ["trade", "read"] as const) {
    const key = keys[role];
    if (key === undefined) continue;
    const e = await sealEnvelope(key, RECIPIENT[role], recipients[RECIPIENT[role]]);
    envelopes[role] = e;
    hashes[role] = await itemHash({ ...e });
  }
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const expires = new Date(now.getTime() + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const body: KeyRequest["body"] = {
    version: 1,
    type: "key_request",
    strategy,
    subaccount,
    nonce,
    expires_at: expires,
    envelopes: hashes,
  };
  return { id: await itemHash(body), body, envelopes };
}
