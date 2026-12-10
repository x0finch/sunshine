// Seals exchange keys in the browser, one envelope per recipient, so the web server only ever
// handles ciphertext. Format: contracts/schemas/key_request.v2.schema.json.
import canonicalize from "canonicalize";
import { itemHash } from "./item-hash";
import type { Manifest } from "./manifest";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration-v2";
import { wordlist } from "@scure/bip39/wordlists/english.js";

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

/**
 * Shown beside the form, so the human can compare it with the words the setup script
 * printed. Eight BIP39 words carry the first 88 bits of SHA-256 over the key's SPKI: easier
 * to compare by eye than hex, and too long to grind a look-alike key for.
 */
export async function keyFingerprint(spki: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", unb64(spki)));
  const bits = [...digest.slice(0, 11)].map((b) => b.toString(2).padStart(8, "0")).join("");
  return Array.from(
    { length: 8 },
    (_, i) => wordlist[parseInt(bits.slice(i * 11, i * 11 + 11), 2)],
  ).join(" ");
}

export interface KeyRequestV2 {
  id: string;
  body: {
    version: 2;
    type: "key_request";
    strategy: string;
    subaccount: string;
    manifest: string;
    nonce: string;
    expires_at: string;
    envelopes: Record<string, string>;
  };
  envelopes: Record<string, Envelope>;
}

/**
 * Keys for slots of the approved manifest, each sealed to the recipient its slot's permission
 * names. The request names the manifest by the hash computed here from the manifest shown,
 * and is not built when that is not the one the engine says is approved.
 * Format: contracts/schemas/key_request.v2.schema.json.
 */
export async function buildRequestV2(
  manifest: Manifest,
  approvedHash: string | null,
  keys: Record<string, ApiKey>,
  recipients: Record<Recipient, string>,
  fresh: Fresh = {},
): Promise<KeyRequestV2> {
  const hash = await itemHash(manifest);
  if (hash !== approvedHash) throw new Error("所示策略描述不是已批准的版本");
  if (Object.keys(keys).length === 0) throw new Error("没有要发送的密钥");
  const envelopes: Record<string, Envelope> = {};
  const hashes: Record<string, string> = {};
  for (const [slot, key] of Object.entries(keys)) {
    const declared = manifest.keys.find((k) => k.slot === slot);
    if (declared === undefined) throw new Error(`策略描述中没有密钥 ${slot}`);
    const to = RECIPIENT[declared.permission];
    const e = await sealEnvelope(key, to, recipients[to]);
    envelopes[slot] = e;
    hashes[slot] = await itemHash({ ...e });
  }
  const body: KeyRequestV2["body"] = {
    version: 2,
    type: "key_request",
    strategy: manifest.id,
    subaccount: manifest.subaccount,
    manifest: hash,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
    envelopes: hashes,
  };
  return { id: await itemHash(body), body, envelopes };
}
