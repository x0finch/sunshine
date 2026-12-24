import { fromBase64Url, toBase64Url, utf8, type Bytes } from "./bytes.ts";
import type { Sealed } from "./requests.ts";

const PURPOSE = "sunshine signed request";
const CURVE = { name: "ECDH", namedCurve: "P-256" };

/** Seals for the engine alone, bound to what it is for: whoever carries it reads nothing. */
export async function seal(to: string, value: unknown, bound: Bytes): Promise<Sealed> {
  const own = (await crypto.subtle.generateKey(CURVE, false, ["deriveBits"])) as CryptoKeyPair;
  const engine = await crypto.subtle.importKey("raw", fromBase64Url(to), CURVE, false, []);
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: engine },
    own.privateKey,
    256,
  );
  const key = await stretch(shared, PURPOSE, ["encrypt"]);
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

/** Opens it with the engine's own key. Raises when it was sealed to another or for something else. */
export async function unseal(own: CryptoKey, sealed: Sealed, bound: Bytes): Promise<unknown> {
  const other = await crypto.subtle.importKey("raw", fromBase64Url(sealed.key), CURVE, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: other }, own, 256);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(sealed.iv), additionalData: bound },
    await stretch(shared, PURPOSE, ["decrypt"]),
    fromBase64Url(sealed.data),
  );
  return JSON.parse(new TextDecoder().decode(plain));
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
