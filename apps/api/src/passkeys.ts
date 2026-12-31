import {
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { cose, decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { fromBase64Url, newSecret, secretHash, toBase64Url } from "@sunshine/shared/bytes";
import type { Assertion } from "@sunshine/shared/requests";
import { and, eq, gt, sql } from "drizzle-orm";
import { dbOf } from "./db.ts";
import { DAY, iso, Refusal, type Env } from "./env.ts";
import { challenges, passkeys, sessions, users } from "./schema.ts";

const CHALLENGE_MS = 5 * 60_000;
const SESSION_MS = 30 * DAY;

export async function newChallenge(env: Env, purpose: string): Promise<string> {
  const challenge = newSecret();
  const expiresAt = iso(Date.now() + CHALLENGE_MS);
  await dbOf(env).insert(challenges).values({ challenge, purpose, expiresAt });
  return challenge;
}

/** The challenge inside the client's data, taken out of store so it is answered once. */
async function answered(env: Env, clientDataJson: string, purpose: string): Promise<string> {
  let challenge: unknown;
  try {
    challenge = (
      JSON.parse(new TextDecoder().decode(fromBase64Url(clientDataJson))) as { challenge?: unknown }
    ).challenge;
  } catch {
    throw new Refusal(400, "看不懂这个通行密钥的回应");
  }
  const found = await dbOf(env)
    .delete(challenges)
    .where(
      and(
        eq(challenges.challenge, String(challenge)),
        eq(challenges.purpose, purpose),
        gt(challenges.expiresAt, iso()),
      ),
    )
    .returning({ challenge: challenges.challenge });
  if (found.length === 0) throw new Refusal(400, "这次验证已经过期，请再试一次");
  return String(challenge);
}

export async function registrationOptions(env: Env, purpose: string, name: string, userId: string) {
  return generateRegistrationOptions({
    rpName: "Sunshine",
    rpID: env.RP_ID,
    userName: name,
    userID: new TextEncoder().encode(userId) as Uint8Array<ArrayBuffer>,
    challenge: fromBase64Url(await newChallenge(env, purpose)),
    // ES256 alone: the engine checks the same key.
    supportedAlgorithmIDs: [-7],
    // Asked for now or never: the phone keeps the trade key under a secret of this passkey.
    extensions: { prf: {} } as never,
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
}

export async function readRegistration(
  env: Env,
  purpose: string,
  response: RegistrationResponseJSON,
) {
  const challenge = await answered(env, response.response.clientDataJSON, purpose);
  const r = await verifyRegistrationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: env.ORIGIN,
    expectedRPID: env.RP_ID,
    requireUserVerification: true,
    supportedAlgorithmIDs: [-7],
  }).catch(() => null);
  if (!r?.verified) throw new Refusal(400, "通行密钥没有通过验证");
  const { id, publicKey } = r.registrationInfo.credential;
  return { id, publicKey: toBase64Url(publicKey), spki: spkiOf(publicKey) };
}

// A P-256 public key in SPKI is this header and the uncompressed point.
const P256 = [
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
];
function spkiOf(publicKey: Uint8Array<ArrayBuffer>): string {
  const key = decodeCredentialPublicKey(publicKey) as unknown as Map<number, Uint8Array>;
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
      publicKey: passkeys.publicKey,
      user: sql<string>`${users.id}`.as("user"),
      role: users.role,
      name: users.name,
    })
    .from(passkeys)
    .innerJoin(users, eq(users.id, passkeys.userId))
    .where(and(eq(passkeys.id, a.credentialId), eq(users.state, "active")));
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
    credential: { id: a.credentialId, publicKey: fromBase64Url(key.publicKey), counter: 0 },
  }).catch(() => null);
  return r?.verified ? { user: key.user, role: key.role, name: key.name } : null;
}

export async function signIn(env: Env, a: Assertion): Promise<string> {
  const challenge = await answered(env, a.clientDataJson, "sign-in");
  const who = await signer(env, a, challenge, env.ORIGIN);
  if (who === null) throw new Refusal(401, "没有认出这个通行密钥");
  return startSession(env, who.user);
}

export async function startSession(env: Env, user: string): Promise<string> {
  const secret = newSecret();
  const hash = await secretHash(secret);
  const expiresAt = iso(Date.now() + SESSION_MS);
  await dbOf(env).insert(sessions).values({ hash, userId: user, expiresAt });
  return secret;
}
export const SESSION_SECONDS = SESSION_MS / 1000;
