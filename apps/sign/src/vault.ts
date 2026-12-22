// The trade key on this phone: encrypted under a secret only the passkey gives out, so it opens
// with the fingerprint and with nothing stored beside it.
import { fromBase64Url, toBase64Url, utf8, type Bytes } from "@sunshine/shared/bytes";
import type { Assertion } from "@sunshine/shared/requests";
import { startAuthentication } from "@simplewebauthn/browser";
import type { TradeKey } from "./algorithms.ts";
import { stretch } from "./seal.ts";

const SALT = utf8("sunshine trade key 1");
export interface Kept {
  iv: Bytes;
  data: ArrayBuffer;
  /** The engine this phone seals to, fixed when the key was put in. */
  engine: string;
}

const db = (): Promise<IDBDatabase> =>
  new Promise((done, fail) => {
    const open = indexedDB.open("vault", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onsuccess = () => done(open.result);
    open.onerror = () => fail(open.error);
  });
async function run<T>(
  mode: IDBTransactionMode,
  work: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const d = await db();
  return new Promise((done, fail) => {
    const tx = d.transaction("keys", mode);
    const request = work(tx.objectStore("keys"));
    tx.oncomplete = () => done(request.result);
    tx.onerror = tx.onabort = () => fail(tx.error);
  });
}
export const kept = (algorithm: string) =>
  run<Kept | undefined>("readonly", (s) => s.get(algorithm) as IDBRequest<Kept | undefined>);
export const forget = (algorithm: string) => run("readwrite", (s) => s.delete(algorithm));

export class NoPrf extends Error {}

/** One fingerprint: the passkey signs `challenge` and gives out the secret the key is under. */
export async function touch(
  challenge: string,
  rpId: string,
): Promise<{ assertion: Assertion; secret: ArrayBuffer }> {
  const r = await startAuthentication({
    optionsJSON: {
      challenge,
      rpId,
      userVerification: "required",
      timeout: 60_000,
      extensions: { prf: { eval: { first: SALT } } } as never,
    },
  });
  const prf = (
    r.clientExtensionResults as { prf?: { results?: { first?: BufferSource | string } } }
  ).prf?.results?.first;
  if (prf === undefined) throw new NoPrf();
  const bytes = typeof prf === "string" ? fromBase64Url(prf) : new Uint8Array(prf as ArrayBuffer);
  return {
    assertion: {
      credentialId: r.id,
      authenticatorData: r.response.authenticatorData,
      clientDataJson: r.response.clientDataJSON,
      signature: r.response.signature,
    },
    secret: bytes.slice().buffer,
  };
}

export async function keep(
  algorithm: string,
  key: TradeKey,
  engine: string,
  rpId: string,
): Promise<void> {
  const { secret } = await touch(toBase64Url(crypto.getRandomValues(new Uint8Array(32))), rpId);
  const under = await stretch(secret, `trade key ${algorithm}`, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(engine) },
    under,
    utf8(JSON.stringify(key)),
  );
  await run("readwrite", (s) => s.put({ iv, data, engine } satisfies Kept, algorithm));
  // Without this the browser may clear it when the phone runs out of space.
  await navigator.storage?.persist?.();
}

export async function open(algorithm: string, k: Kept, secret: ArrayBuffer): Promise<TradeKey> {
  const under = await stretch(secret, `trade key ${algorithm}`, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: k.iv, additionalData: utf8(k.engine) },
    under,
    k.data,
  );
  return JSON.parse(new TextDecoder().decode(plain)) as TradeKey;
}
