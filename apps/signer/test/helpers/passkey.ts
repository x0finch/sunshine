// A software passkey for tests: builds the assertion an iPhone would return.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import type { Assertion, PasskeyConfig } from "../../src/passkey.ts";
import { challengeFor } from "../../src/passkey.ts";

export function softPasskey(rpId = "console.example", origin = "https://console.example") {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, isoBase64URL.toBuffer(jwk.x!)],
    [-3, isoBase64URL.toBuffer(jwk.y!)],
  ]);
  const credentialId = isoBase64URL.fromBuffer(new Uint8Array([1, 2, 3, 4]));
  const config: PasskeyConfig & { publicKeySpki: string } = {
    publicKeySpki: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    credentialId,
    publicKey: isoBase64URL.fromBuffer(isoCBOR.encode(cose)),
    rpId,
    origin,
  };
  const approve = (
    itemId: string,
    over: { origin?: string; rpId?: string; flags?: number; challenge?: string } = {},
  ): Assertion => {
    const rpIdHash = createHash("sha256")
      .update(over.rpId ?? rpId)
      .digest();
    // 0x05: user present and user verified.
    const authData = Buffer.concat([rpIdHash, Buffer.from([over.flags ?? 0x05, 0, 0, 0, 0])]);
    const clientData = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: over.challenge ?? challengeFor(itemId),
        origin: over.origin ?? origin,
      }),
    );
    const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    return {
      credentialId,
      authenticatorData: authData.toString("base64url"),
      clientDataJson: clientData.toString("base64url"),
      signature: sign("sha256", signed, privateKey).toString("base64url"),
    };
  };
  return { config, approve };
}
