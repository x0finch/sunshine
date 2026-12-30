// Opens what the phone sealed for this engine alone, so the frontend that carries a signed exchange
// request cannot read it.
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fromBase64Url, toBase64Url, type Bytes } from "@sunshine/shared/bytes";
import type { Sealed } from "@sunshine/shared/requests";
import { unseal } from "@sunshine/shared/seal";

export class Seal {
  /** The uncompressed point the phone seals to, in base64url. */
  readonly public: string;
  readonly #key: Promise<CryptoKey>;

  constructor(path: string) {
    if (!existsSync(path)) {
      const made = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
      writeFileSync(path, made.export({ type: "pkcs8", format: "pem" }), {
        flag: "wx",
        mode: 0o600,
      });
    }
    const jwk = createPrivateKey(readFileSync(path)).export({ format: "jwk" });
    this.public = toBase64Url(
      new Uint8Array([4, ...fromBase64Url(jwk.x!), ...fromBase64Url(jwk.y!)]),
    );
    const curve = { name: "ECDH", namedCurve: "P-256" };
    this.#key = crypto.subtle.importKey("jwk", jwk as JsonWebKey, curve, false, ["deriveBits"]);
  }

  /** Raises when it was sealed to another key or for another order. */
  async open(sealed: Sealed, bound: Bytes): Promise<unknown> {
    return unseal(await this.#key, sealed, bound);
  }
}
