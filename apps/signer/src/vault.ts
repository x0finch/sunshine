// Trade keys at rest: AES-256-GCM under the master key, in the signer's own database
// (library_keys). The master key never enters the database; the item store and every other
// component only ever see the browser's envelopes.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ApiKey } from "./intake.ts";
import type { StateDb } from "./state/db.ts";

/** Passkey-signed request ids already used, until they expire: each request acts once. */
export interface Vault {
  used(request: string): Promise<boolean>;
  /** Marks a request used: it can never be applied again. */
  markUsed(request: string, expiresAt: string): Promise<void>;
}

export function masterKey(hex: string): Buffer {
  const master = Buffer.from(hex, "hex");
  if (master.length !== 32) throw new Error("the master key must be 32 bytes of hex");
  return master;
}

/** The key's name is bound in as associated data, so entries cannot be swapped. */
function sealKey(master: Buffer, key: ApiKey, subaccount: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", master, iv);
  c.setAAD(Buffer.from(subaccount));
  const ct = Buffer.concat([c.update(JSON.stringify(key), "utf8"), c.final(), c.getAuthTag()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64") };
}

function openKey(master: Buffer, e: { iv: string; ct: string }, subaccount: string): ApiKey {
  const raw = Buffer.from(e.ct, "base64");
  const d = createDecipheriv("aes-256-gcm", master, Buffer.from(e.iv, "base64"));
  d.setAAD(Buffer.from(subaccount));
  d.setAuthTag(raw.subarray(raw.length - 16));
  const text = Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]);
  return JSON.parse(text.toString("utf8")) as ApiKey;
}

/** A library key's associated data: its key id, so a sealed key opens only as the key its row names. */
const libraryAad = (keyId: string): string => `library/${keyId}`;

export function sealLibraryKey(master: Buffer, key: ApiKey, keyId: string) {
  return sealKey(master, key, libraryAad(keyId));
}

export function openLibraryKey(
  master: Buffer,
  sealed: { iv: string; ct: string },
  keyId: string,
): ApiKey {
  return openKey(master, sealed, libraryAad(keyId));
}

export class DbVault implements Vault {
  private readonly db: StateDb;
  private readonly now: () => Date;

  constructor(db: StateDb, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  used(request: string): Promise<boolean> {
    return this.db.vaultUsed(request);
  }

  markUsed(request: string, expiresAt: string): Promise<void> {
    return this.db.vaultMarkUsed(request, expiresAt, this.now());
  }
}
