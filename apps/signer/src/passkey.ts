// A human's approval: a WebAuthn assertion whose challenge is the 32 bytes of an item id. The
// public key is fixed in the signer's deploy config, never read from the item store.
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";

export interface PasskeyConfig {
  /** base64url credential id. */
  credentialId: string;
  /** base64url COSE public key (P-256 on an iPhone). */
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

/** True only for the configured passkey, user-verified, over exactly this item id. */
export async function verifyApproval(
  itemId: string,
  assertion: Assertion,
  config: PasskeyConfig,
): Promise<boolean> {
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
