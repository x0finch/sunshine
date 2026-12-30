// Everything that is done with a key the owner signs with, from the fingerprint to what is handed to the
// engine: each of these asks for one fingerprint, opens or locks the key for as long as that takes, and
// gives back an envelope in which no key can be read. A page calls one of them and never sees a key.
import { signerOf, type ExchangeKey } from "@sunshine/capabilities/sign";
import { hashOf, hex } from "@sunshine/shared/bytes";
import type { ShownOrder } from "@sunshine/shared/records";
import {
  challengeText,
  keyBinding,
  type Envelope,
  type Locked,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { seal } from "@sunshine/shared/seal";
import { lock, open, timed, touch, wipe } from "./vault.ts";

/** Where the passkey is asked for, the engine's key to seal to, and how far the engine's clock is ahead. */
export interface With {
  rpId: string;
  engine: string;
  ahead: number;
}
/** No capability of that name signs anything: nothing was asked of the owner. */
export class NoSigner extends Error {}
const signer = (capability: string) => {
  const found = signerOf(capability);
  if (found === null) throw new NoSigner(capability);
  return found;
};

/** Signs the very request the owner was shown, and seals it to the engine under what was shown. */
export async function signOrder(
  id: string,
  shown: ShownOrder,
  key: Locked,
  on: With,
): Promise<Envelope> {
  const exchange = signer(shown.capability);
  const content = await hashOf(shown);
  // The exchange's seconds start here; the engine's clock and this one were just compared.
  const request: OwnerRequest = {
    id: crypto.randomUUID(),
    kind: "signOrder",
    target: id,
    hash: hex(content),
    ...timed(on.ahead),
  };
  const challenge = await challengeText(request);
  const { assertion, secret } = await touch(challenge, on.rpId, key.credential);
  const signed = await open(shown.key, key, secret)
    .then((opened) => exchange.signOrder(shown.request, opened, request.signedAt))
    .finally(() => wipe(secret));
  const sealed = await seal(on.engine, signed, content);
  return { request, assertion, sealed, locked: null };
}

/** Signs one question that trades nothing, so that the exchange sees the key used. */
export async function useKey(
  of: { id: string; capability: string; secret: string },
  key: Locked,
  on: With,
): Promise<Envelope> {
  const exchange = signer(of.capability);
  const request: Extract<OwnerRequest, { kind: "useKey" }> = {
    id: crypto.randomUUID(),
    kind: "useKey",
    target: of.id,
    ...timed(on.ahead),
  };
  const challenge = await challengeText(request);
  const { assertion, secret } = await touch(challenge, on.rpId, key.credential);
  const signed = await open(of.id, key, secret)
    .then((opened) => exchange.signQuery(exchange.buildKeyInfoQuery(), opened, request.signedAt))
    .finally(() => wipe(secret));
  const bound = await keyBinding({ target: of.id, secret: of.secret, capability: of.capability });
  const sealed = await seal(on.engine, signed, bound);
  return { request, assertion, sealed, locked: null };
}

/** Hands a typed key over. One the engine keeps is sealed to it; of one the owner signs with the engine
 * learns from one signed question, never from the key, which is locked under the passkey's secret. */
export async function addKey(
  given: { name: string; capability: string; secret: string; key: ExchangeKey },
  on: With,
): Promise<Envelope> {
  const { name, capability, key } = given;
  const exchange = signer(capability);
  const manual = exchange.secrets[given.secret]?.signing === "manual";
  const request: Extract<OwnerRequest, { kind: "addKey" }> = {
    id: crypto.randomUUID(),
    kind: "addKey",
    target: crypto.randomUUID(),
    name,
    capability,
    secret: given.secret,
    ...timed(on.ahead),
  };
  const challenge = await challengeText(request);
  const { assertion, secret } = await touch(challenge, on.rpId);
  try {
    let told: unknown = key;
    if (manual)
      told = await exchange.signQuery(exchange.buildKeyInfoQuery(), key, request.signedAt);
    const bound = await keyBinding(request);
    const sealed = await seal(on.engine, told, bound);
    let locked: Locked | null = null;
    if (manual) locked = await lock(request.target, key, secret, assertion.credentialId);
    return { request, assertion, sealed, locked };
  } finally {
    wipe(secret);
  }
}
