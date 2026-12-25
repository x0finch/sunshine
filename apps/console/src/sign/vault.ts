// A trade key is stored locked under a secret that only the administrator's passkey gives out.
// A passkey kept in iCloud Keychain or Google Password Manager gives the same secret on each of
// the person's devices, so a new phone opens the key and the server that stores it never can.
import { fromBase64Url, toBase64Url, utf8 } from "@sunshine/shared/bytes";
import type { VenueKey } from "@sunshine/venues/request";
import { REQUEST_SECONDS, type Assertion, type Locked } from "@sunshine/shared/requests";
import { stretch } from "@sunshine/shared/seal";
import { startAuthentication } from "@simplewebauthn/browser";

const SALT = utf8("sunshine trade key 1");
export class NoPrf extends Error {}

/** When something is signed, and until when the engine may take it. */
export const timed = (ahead: number) => {
  const at = Date.now() + ahead;
  return {
    signed_at: new Date(at).toISOString(),
    expires_at: new Date(at + REQUEST_SECONDS * 1000).toISOString(),
  };
};

/** One fingerprint: the passkey signs `challenge` and gives out the secret the keys are under. */
export async function touch(
  challenge: string,
  rpId: string,
  credential?: string,
): Promise<{ assertion: Assertion; secret: ArrayBuffer | null }> {
  const r = await startAuthentication({
    optionsJSON: {
      challenge,
      rpId,
      userVerification: "required",
      timeout: 60_000,
      ...(credential && { allowCredentials: [{ id: credential, type: "public-key" as const }] }),
      extensions: { prf: { eval: { first: SALT } } } as never,
    },
  });
  const prf = (
    r.clientExtensionResults as { prf?: { results?: { first?: BufferSource | string } } }
  ).prf?.results?.first;
  const bytes =
    prf === undefined
      ? null
      : typeof prf === "string"
        ? fromBase64Url(prf)
        : new Uint8Array(prf as ArrayBuffer);
  return {
    assertion: {
      credentialId: r.id,
      authenticatorData: r.response.authenticatorData,
      clientDataJson: r.response.clientDataJSON,
      signature: r.response.signature,
    },
    secret: bytes && bytes.slice().buffer,
  };
}

const purpose = (id: string) => `sunshine trade key ${id}`;

export async function lock(
  id: string,
  key: VenueKey,
  secret: ArrayBuffer | null,
  credential: string,
): Promise<Locked> {
  if (secret === null) throw new NoPrf();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(id) },
    await stretch(secret, purpose(id), ["encrypt"]),
    utf8(JSON.stringify(key)),
  );
  return { credential, iv: toBase64Url(iv), data: toBase64Url(new Uint8Array(data)) };
}

export async function open(id: string, k: Locked, secret: ArrayBuffer | null): Promise<VenueKey> {
  if (secret === null) throw new NoPrf();
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(k.iv), additionalData: utf8(id) },
    await stretch(secret, purpose(id), ["decrypt"]),
    fromBase64Url(k.data),
  );
  return JSON.parse(new TextDecoder().decode(plain)) as VenueKey;
}
