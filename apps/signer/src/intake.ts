// Key intake: a human's exchange keys arrive encrypted in the browser to one recipient each,
// with a passkey signature over the request id (contracts/schemas/library_key.schema.json).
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
import { canonical } from "./codec.ts";

export type Recipient = "signer" | "supervisor";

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

function wrapKey(shared: Buffer, epk: Buffer, recipient: Recipient): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, epk, `sunshine/key-intake/v1/${recipient}`, 32));
}

export function envelopeHash(e: Envelope): string {
  return createHash("sha256")
    .update(canonical({ ...e }))
    .digest("hex");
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
