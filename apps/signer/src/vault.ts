// Trade keys at rest: AES-256-GCM under the master key, in the signer's own storage. The item
// store and every other component only ever see the browser's envelopes.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ApiKey } from "./intake.ts";
import { fingerprint } from "./intake.ts";
import { writeAtomic } from "./local.ts";

interface Sealed {
  iv: string;
  ct: string;
}

interface Entry {
  key: Sealed;
  fingerprint: string;
  request: string;
  storedAt: string;
}

interface VaultFile {
  keys: Record<string, Entry>;
  // Request ids already used, with their expiry: a replayed request could restore an old key.
  used: Record<string, string>;
}

export interface Vault {
  get(subaccount: string): ApiKey | null;
  put(subaccount: string, key: ApiKey, request: string, expiresAt: string): void;
  used(request: string): boolean;
  fingerprints(): Record<string, string>;
}

export class FileVault implements Vault {
  private readonly path: string;
  private readonly master: Buffer;
  private data: VaultFile;

  constructor(path: string, masterHex: string) {
    this.path = path;
    this.master = Buffer.from(masterHex, "hex");
    if (this.master.length !== 32) throw new Error("the master key must be 32 bytes of hex");
    try {
      this.data = JSON.parse(readFileSync(path, "utf8")) as VaultFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.data = { keys: {}, used: {} };
    }
  }

  private seal(text: string, aad: string): Sealed {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.master, iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(text, "utf8"), c.final(), c.getAuthTag()]);
    return { iv: iv.toString("base64"), ct: ct.toString("base64") };
  }

  private open(s: Sealed, aad: string): string {
    const raw = Buffer.from(s.ct, "base64");
    const d = createDecipheriv("aes-256-gcm", this.master, Buffer.from(s.iv, "base64"));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString("utf8");
  }

  get(subaccount: string): ApiKey | null {
    const e = this.data.keys[subaccount];
    // The subaccount is bound in as associated data, so entries cannot be swapped.
    return e === undefined ? null : (JSON.parse(this.open(e.key, subaccount)) as ApiKey);
  }

  put(subaccount: string, key: ApiKey, request: string, expiresAt: string): void {
    const now = Date.now();
    for (const [id, exp] of Object.entries(this.data.used)) {
      if (Date.parse(exp) < now) delete this.data.used[id];
    }
    this.data.used[request] = expiresAt;
    this.data.keys[subaccount] = {
      key: this.seal(JSON.stringify(key), subaccount),
      fingerprint: fingerprint(key.apiKey),
      request,
      storedAt: new Date(now).toISOString(),
    };
    writeAtomic(this.path, JSON.stringify(this.data));
  }

  used(request: string): boolean {
    return request in this.data.used;
  }

  fingerprints(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.data.keys).map(([s, e]) => [s, e.fingerprint]));
  }
}
