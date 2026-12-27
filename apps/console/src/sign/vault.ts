// A trade key is stored locked under a secret that only the administrator's passkey gives out.
// A passkey kept in iCloud Keychain or Google Password Manager gives the same secret on each of
// the person's devices, so a new phone opens the key and the server that stores it never can.
import { fromBase64Url, toBase64Url, utf8 } from "@sunshine/shared/bytes";
import type { ExchangeKey } from "@sunshine/exchanges/request";
import { REQUEST_SECONDS, type Assertion, type Locked } from "@sunshine/shared/requests";
import { stretch } from "@sunshine/shared/seal";
import { ApiError } from "@/api";
import { alone } from "./alone";
import { startAuthentication } from "@simplewebauthn/browser";

const SALT = utf8("sunshine trade key 1");
export class NoPrf extends Error {}
/** The person cancelled, was not known, or has no such passkey here: a browser does not say which. */
export class NotSeen extends Error {}

/** Why nothing was signed, as a title and what helps. Seen or not is told apart: who was seen need
 * not try their face again. `so` is what did not happen. */
export function whyUnsigned(e: unknown, so: string, again = "可以再试一次"): [string, string] {
  if (e instanceof ApiError) return [e.message, so];
  if (e instanceof NotSeen) return [`刷脸没有完成，${so}`, again];
  return [
    `交易密钥打不开，${so}`,
    e instanceof NoPrf
      ? "请用 iOS 18.4 以上，或添加密钥时用的那台手机"
      : "再试一次，还不行就到密钥页重新添加",
  ];
}

/** When something is signed, and until when the engine may take it. */
export const timed = (ahead: number) => {
  const at = Date.now() + ahead;
  return {
    signed_at: new Date(at).toISOString(),
    expires_at: new Date(at + REQUEST_SECONDS * 1000).toISOString(),
  };
};

/** Whatever opened a key or was opened goes as soon as it has been used. A text cannot be wiped, so
 * the key itself is only let go of. */
export const wipe = (...used: (ArrayBuffer | null)[]): void => {
  for (const b of used) if (b) new Uint8Array(b).fill(0);
};

/** One fingerprint: the passkey signs `challenge` and gives out the secret the keys are under, which
 * who asked for it wipes. */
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
  }).catch(() => {
    throw new NotSeen();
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
  const secret = bytes && bytes.slice().buffer;
  if (bytes) wipe(bytes.buffer);
  return {
    assertion: {
      credentialId: r.id,
      authenticatorData: r.response.authenticatorData,
      clientDataJson: r.response.clientDataJSON,
      signature: r.response.signature,
    },
    secret,
  };
}

const purpose = (id: string) => `sunshine trade key ${id}`;

export async function lock(
  id: string,
  key: ExchangeKey,
  secret: ArrayBuffer | null,
  credential: string,
): Promise<Locked> {
  if (secret === null) throw new NoPrf();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = utf8(JSON.stringify(key));
  const data = await crypto.subtle
    .encrypt(
      { name: "AES-GCM", iv, additionalData: utf8(id) },
      await stretch(secret, purpose(id), ["encrypt"]),
      plain,
    )
    .finally(() => wipe(plain.buffer));
  return { credential, iv: toBase64Url(iv), data: toBase64Url(new Uint8Array(data)) };
}

export async function open(
  id: string,
  k: Locked,
  secret: ArrayBuffer | null,
): Promise<ExchangeKey> {
  // Once more at the last moment, whatever asked for it.
  const free = alone();
  try {
    if (secret === null) throw new NoPrf();
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(k.iv), additionalData: utf8(id) },
      await stretch(secret, purpose(id), ["decrypt"]),
      fromBase64Url(k.data),
    );
    try {
      return JSON.parse(new TextDecoder().decode(plain)) as ExchangeKey;
    } finally {
      wipe(plain);
    }
  } finally {
    free();
  }
}
