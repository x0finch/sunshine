// A human's approval: a WebAuthn assertion whose challenge is the 32 bytes of an item id. The
// public key is fixed in the signer's deploy config, never read from the item store. An iPhone's
// passkey comes with no attestation, so nothing here can tell which device made it.
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { createPublicKey } from "node:crypto";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";

export interface PasskeyConfig {
  /** base64url credential id. */
  credentialId: string;
  /** base64url COSE public key (P-256 on an iPhone); loadConfig converts the console's SPKI. */
  publicKey: string;
  rpId: string;
  origin: string;
}

export interface Assertion {
  credentialId: string;
  authenticatorData: string;
  clientDataJson: string;
  signature: string;
}

export function challengeFor(itemId: string): string {
  return isoBase64URL.fromBuffer(Uint8Array.from(Buffer.from(itemId, "hex")));
}

/**
 * True only for the configured passkey, user-verified, over exactly this item id. With no
 * passkey configured nothing verifies.
 */
export async function verifyApproval(
  itemId: string,
  assertion: Assertion,
  config: PasskeyConfig | null,
): Promise<boolean> {
  if (config === null) return false;
  if (assertion.credentialId !== config.credentialId) return false;
  try {
    const result = await verifyAuthenticationResponse({
      response: {
        id: assertion.credentialId,
        rawId: assertion.credentialId,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          authenticatorData: assertion.authenticatorData,
          clientDataJSON: assertion.clientDataJson,
          signature: assertion.signature,
        },
      },
      expectedChallenge: challengeFor(itemId),
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      requireUserVerification: true,
      // Synced passkeys report a zero counter, so replay is stopped by the item id instead:
      // an approval names one item, and the signer acts on each item once.
      credential: {
        id: config.credentialId,
        publicKey: isoBase64URL.toBuffer(config.publicKey),
        counter: 0,
      },
    });
    return result.verified;
  } catch {
    return false;
  }
}

/** The browser hands out a P-256 key as SPKI; WebAuthn verification wants it as COSE. */
export function spkiToCose(spki: string): string {
  const jwk = createPublicKey({
    key: Buffer.from(spki, "base64url"),
    format: "der",
    type: "spki",
  }).export({ format: "jwk" });
  if (jwk.crv !== "P-256" || !jwk.x || !jwk.y) throw new Error("approval passkey must be P-256");
  const cose = new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, isoBase64URL.toBuffer(jwk.x)],
    [-3, isoBase64URL.toBuffer(jwk.y)],
  ]);
  return isoBase64URL.fromBuffer(isoCBOR.encode(cose));
}
