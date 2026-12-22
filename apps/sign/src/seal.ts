import { fromBase64Url, toBase64Url, utf8, type Bytes } from "@sunshine/shared/bytes";
import type { Sealed } from "@sunshine/shared/requests";

/** Seals for the engine alone, bound to one order's content: whoever carries it reads nothing. */
export async function seal(to: string, value: unknown, bound: Bytes): Promise<Sealed> {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const own = (await crypto.subtle.generateKey(curve, false, ["deriveBits"])) as CryptoKeyPair;
  const engine = await crypto.subtle.importKey("raw", fromBase64Url(to), curve, false, []);
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: engine },
    own.privateKey,
    256,
  );
  const key = await stretch(shared, "sunshine signed request", ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: bound },
    key,
    utf8(JSON.stringify(value)),
  );
  const point = (await crypto.subtle.exportKey("raw", own.publicKey)) as ArrayBuffer;
  return {
    key: toBase64Url(new Uint8Array(point)),
    iv: toBase64Url(iv),
    data: toBase64Url(new Uint8Array(data)),
  };
}

export async function stretch(
  secret: ArrayBuffer,
  purpose: string,
  uses: KeyUsage[],
): Promise<CryptoKey> {
  const from = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const how = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8(purpose) };
  return crypto.subtle.deriveKey(how, from, { name: "AES-GCM", length: 256 }, false, uses);
}
