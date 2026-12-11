// Trade keys at rest: AES-256-GCM under the master key, in the signer's own database. The
// master key never enters the database; the item store and every other component only ever
// see the browser's envelopes.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ApiKey } from "./intake.ts";
import { fingerprint } from "./intake.ts";
import type { StateDb, VaultEntry, VaultPut } from "./state/db.ts";

export interface Vault {
  get(subaccount: string): Promise<ApiKey | null>;
  put(subaccount: string, key: ApiKey, request: string, expiresAt: string): Promise<void>;
  /** The key sealed for storing, to commit with what else the signer writes about it. */
  sealed(subaccount: string, key: ApiKey, request: string, expiresAt: string): VaultPut;
  /** Stores a key sealed by `sealed`, alone. */
  store(put: VaultPut): Promise<void>;
  used(request: string): Promise<boolean>;
  /** Marks a request used without storing anything: it can never be applied. */
  markUsed(request: string, expiresAt: string): Promise<void>;
  fingerprints(): Promise<Record<string, string>>;
}

export function masterKey(hex: string): Buffer {
  const master = Buffer.from(hex, "hex");
  if (master.length !== 32) throw new Error("the master key must be 32 bytes of hex");
  return master;
}

/** The subaccount is bound in as associated data, so entries cannot be swapped. */
export function sealKey(master: Buffer, key: ApiKey, subaccount: string) {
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

/**
 * A library key's associated data: its key id, under a prefix no `vault_keys` name can carry (a
 * slot name is at most 32 characters, a key id 64), so a sealed key opens only as the key its
 * row names.
 */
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
  private readonly master: Buffer;
  private readonly now: () => Date;

  constructor(db: StateDb, masterHex: string, now: () => Date = () => new Date()) {
    this.db = db;
    this.master = masterKey(masterHex);
    this.now = now;
  }

  async get(subaccount: string): Promise<ApiKey | null> {
    const e = (await this.db.vaultEntries())[subaccount];
    return e === undefined ? null : openKey(this.master, e, subaccount);
  }

  async put(subaccount: string, key: ApiKey, request: string, expiresAt: string): Promise<void> {
    await this.db.vaultPut(this.sealed(subaccount, key, request, expiresAt));
  }

  async store(put: VaultPut): Promise<void> {
    await this.db.vaultPut(put);
  }

  sealed(subaccount: string, key: ApiKey, request: string, expiresAt: string): VaultPut {
    const now = this.now();
    const entry: VaultEntry = {
      ...sealKey(this.master, key, subaccount),
      fingerprint: fingerprint(key.apiKey),
      request,
      storedAt: now.toISOString(),
    };
    return { subaccount, entry, expiresAt, now };
  }

  used(request: string): Promise<boolean> {
    return this.db.vaultUsed(request);
  }

  markUsed(request: string, expiresAt: string): Promise<void> {
    return this.db.vaultMarkUsed(request, expiresAt);
  }

  async fingerprints(): Promise<Record<string, string>> {
    const entries = await this.db.vaultEntries();
    return Object.fromEntries(Object.entries(entries).map(([s, e]) => [s, e.fingerprint]));
  }
}
