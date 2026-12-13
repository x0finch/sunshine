// Seals exchange keys in the browser, one envelope per recipient, so the web server only ever
// handles ciphertext. The key library (library.ts) carries each envelope to its recipient.
import canonicalize from "canonicalize";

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
