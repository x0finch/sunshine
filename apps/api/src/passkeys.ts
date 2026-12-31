// The owner's passkey as what signs a request: every one that changes something carries an assertion
// over exactly what it asks, and it is checked here against the key Better Auth keeps. Signing in is
// Better Auth's (auth.ts).
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { cose, decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { toBase64Url } from "@sunshine/shared/bytes";
import type { Assertion } from "@sunshine/shared/requests";
import { and, eq, sql } from "drizzle-orm";
import { dbOf } from "./db.ts";
import type { Env } from "./env.ts";
import { passkey, user } from "./schema.ts";

/** The key's bytes, of the base64 Better Auth keeps it in. */
const keyOf = (stored: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(stored), (c) => c.charCodeAt(0));

// A P-256 public key in SPKI is this header and the uncompressed point.
const P256 = [
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
];
/** A passkey's public key as the engine and the phone know it, of how Better Auth keeps it. */
export function spkiOf(stored: string): string {
  const key = decodeCredentialPublicKey(keyOf(stored)) as unknown as Map<number, Uint8Array>;
  return toBase64Url(
    new Uint8Array([...P256, ...key.get(cose.COSEKEYS.x)!, ...key.get(cose.COSEKEYS.y)!]),
  );
}

/** Who made this assertion over exactly this challenge, at this address; null when nobody known did. */
export async function signer(
  env: Env,
  a: Assertion,
  challenge: string,
  origin: string,
): Promise<{ user: string; role: string; name: string } | null> {
  const found = await dbOf(env)
    .select({
      publicKey: passkey.publicKey,
      user: sql<string>`${user.id}`.as("user"),
      role: user.role,
      name: user.name,
    })
    .from(passkey)
    .innerJoin(user, eq(user.id, passkey.userId))
    .where(and(eq(passkey.credentialID, a.credentialId), eq(user.state, "active")));
  const key = found[0];
  if (key === undefined) return null;
  const r = await verifyAuthenticationResponse({
    response: {
      id: a.credentialId,
      rawId: a.credentialId,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        authenticatorData: a.authenticatorData,
        clientDataJSON: a.clientDataJson,
        signature: a.signature,
      },
    },
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: env.RP_ID,
    requireUserVerification: true,
    credential: { id: a.credentialId, publicKey: keyOf(key.publicKey), counter: 0 },
  }).catch(() => null);
  return r?.verified ? { user: key.user, role: key.role, name: key.name } : null;
}
