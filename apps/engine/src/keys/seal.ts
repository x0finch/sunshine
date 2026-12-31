// Opens what the phone sealed for this engine alone, so the frontend that carries a signed exchange
// request cannot read it. The key is worked out from ENGINE_TOKEN, and kept nowhere: another
// ENGINE_TOKEN is another key, and what was sealed to the one before opens no more.
import { createECDH, createPrivateKey, hkdfSync } from "node:crypto";
import { toBase64Url, type Bytes } from "@sunshine/shared/bytes";
import type { Sealed } from "@sunshine/shared/requests";
import { seal, unseal } from "@sunshine/shared/seal";

/** The order of P-256: a private key is a number above 0 and below it. */
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const CURVE = { name: "ECDH", namedCurve: "P-256" };

/** The private key that belongs to this ENGINE_TOKEN, and to no other. ENGINE_TOKEN is no password
 * but 32 random bytes, so one step of HKDF is all it takes. The frontend never sees ENGINE_TOKEN,
 * only the credential worked out from it in another way (`engineCredential`), from which this
 * cannot be worked out. */
function privateOf(token: string): Buffer {
  for (let n = 0; ; n++) {
    const bytes = Buffer.from(hkdfSync("sha256", token, "sunshine", `engine seal key ${n}`, 32));
    const value = BigInt(`0x${bytes.toString("hex")}`);
    // Out of range one time in four billion: then the next one.
    if (value > 0n && value < ORDER) return bytes;
  }
}

/** The private key of this credential, as a JWK. */
export function jwkOf(token: string): JsonWebKey {
  const d = privateOf(token);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey();
  const b64 = (b: Buffer) => b.toString("base64url");
  const [x, y] = [point.subarray(1, 33), point.subarray(33)];
  return { kty: "EC", crv: "P-256", d: b64(d), x: b64(x), y: b64(y) };
}

export class Seal {
  /** The uncompressed point the phone seals to, in base64url. */
  readonly public: string;
  readonly #key: Promise<CryptoKey>;

  constructor(jwk: JsonWebKey) {
    const point = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x!, "base64url"),
      Buffer.from(jwk.y!, "base64url"),
    ]);
    this.public = toBase64Url(new Uint8Array(point));
    this.#key = crypto.subtle.importKey("jwk", jwk, CURVE, false, ["deriveBits"]);
  }

  /** The engine's own, worked out from its credential. */
  static of(token: string): Seal {
    return new Seal(jwkOf(token));
  }

  /** One an engine before kept in a file, as PEM. */
  static fromPem(pem: string): Seal {
    return new Seal(createPrivateKey(pem).export({ format: "jwk" }) as JsonWebKey);
  }

  /** Raises when it was sealed to another key or for another order. */
  async open(sealed: Sealed, bound: Bytes): Promise<unknown> {
    return unseal(await this.#key, sealed, bound);
  }

  /** Seals it anew to another key, bound to the same: what was sealed to an engine before. */
  async moveTo(to: Seal, sealed: Sealed, bound: Bytes): Promise<Sealed> {
    const opened = await this.open(sealed, bound);
    return seal(to.public, opened, bound);
  }
}
