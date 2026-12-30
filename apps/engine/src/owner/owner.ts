// Whether the owner's passkey signed exactly this, checked against the key a human put in the
// configuration: the frontend's word is never enough.
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { cose, isoCBOR } from "@simplewebauthn/server/helpers";
import { fromBase64Url, hashOf, toBase64Url } from "@sunshine/shared/bytes";
import type { Assertion } from "@sunshine/shared/requests";
import type { Config } from "../config.ts";
import type { Asked } from "../store/things.ts";

async function coseOf(spki: string): Promise<Uint8Array<ArrayBuffer>> {
  // Refuses any key but one of P-256.
  const key = await crypto.subtle.importKey(
    "spki",
    fromBase64Url(spki),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  return isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [cose.COSEKEYS.kty, cose.COSEKTY.EC2],
      [cose.COSEKEYS.alg, cose.COSEALG.ES256],
      [cose.COSEKEYS.crv, cose.COSECRV.P256],
      [cose.COSEKEYS.x, point.slice(1, 33)],
      [cose.COSEKEYS.y, point.slice(33)],
    ]),
  );
}

/** Raises when a key in the configuration could never verify anything. */
export const checkOwner = (config: Config): Promise<unknown> =>
  Promise.all(config.owner.map((k) => coseOf(k.spki)));

export async function signedByOwner(
  request: Asked,
  a: Assertion | null,
  config: Config,
): Promise<boolean> {
  const key = config.owner.find((k) => k.credentialId === a?.credentialId);
  if (a === null || key === undefined) return false;
  try {
    const r = await verifyAuthenticationResponse({
      response: {
        id: key.credentialId,
        rawId: key.credentialId,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          authenticatorData: a.authenticatorData,
          clientDataJSON: a.clientDataJson,
          signature: a.signature,
        },
      },
      expectedChallenge: toBase64Url(await hashOf(request)),
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      requireUserVerification: true,
      credential: { id: key.credentialId, publicKey: await coseOf(key.spki), counter: 0 },
    });
    return r.verified;
  } catch {
    return false;
  }
}
