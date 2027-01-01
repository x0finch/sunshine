// What a human sets on the machine. No strategy, agent or page reaches any of it.
import { LINE } from "@sunshine/shared/link";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";

/** The owner's passkey, as the console's page 用户 shows it. */
export interface OwnerKey {
  credentialId: string;
  spki: string;
}

/** How fast it goes, in seconds; what the engine does does not depend on it. */
export const PACE = {
  sync: 1.5,
  /** How often it asks while the frontend can tell it by itself that there is something: only to find
   * what it was not told of, as when telling it failed. What waits there is good for two minutes.
   * That it is there the line shows. */
  linked: 60,
  /** How often it gives its sign of life while it waits for its next call; see serve.ts. */
  alive: 30,
  /** How long figures that only moved may wait before the frontend is told, while nobody looks at
   * them. What a strategy says in words, and whatever follows from something that happened, is
   * told at once. */
  figures: 1800,
  /** How often it asks over its line whether the frontend is there, and how long it waits for the
   * answer. */
  ping: 25,
  pong: 10,
  poll: 2,
  /** The longest it waits before it tries to start again, as the frontend did not answer. */
  retry: 15,
  /** The longest a strategy may take over one call. */
  call: 60,
  load: 60,
  /** How long the owner is kept waiting for what a command came to. */
  command: 15,
  /** The longest a strategy's process waits for its next thing to do in one go: the clock may be set
   * meanwhile. */
  sleep: 30,
};

interface Settings {
  data: string;
  url: string;
  /** Where its line to the frontend is asked for; without it, at the frontend's own address. */
  line?: string;
  token: string;
  owner: OwnerKey[];
  rpId: string;
  origin: string;
  trading?: boolean;
  heartbeatUrl?: string;
  /** The most memory a package's process may take. */
  packageBytes?: number;
  pace?: typeof PACE;
}

export class Config {
  readonly data: string;
  readonly url: string;
  readonly line: string;
  readonly token: string;
  readonly owner: readonly OwnerKey[];
  readonly rpId: string;
  readonly origin: string;
  readonly trading: boolean;
  readonly heartbeatUrl: string;
  readonly packageBytes: number;
  readonly pace: typeof PACE;

  constructor(s: Settings) {
    this.data = s.data;
    this.url = s.url;
    this.line = s.line ?? s.url.replace(/^http/, "ws") + LINE.path;
    this.token = s.token;
    this.owner = s.owner;
    this.rpId = s.rpId;
    this.origin = s.origin;
    this.trading = s.trading ?? false;
    this.heartbeatUrl = s.heartbeatUrl ?? "";
    this.packageBytes = s.packageBytes ?? 1 << 30;
    this.pace = s.pace ?? PACE;
  }

  /** Where the engine keeps what it knows, made when it is not there yet. */
  prepare(): string {
    mkdirSync(this.data, { recursive: true, mode: 0o711 });
    // What packages of an engine that was cut off left behind.
    rmSync(join(this.data, "packages"), { recursive: true, force: true });
    return this.data;
  }

  toJSON(): object {
    // oxlint-disable-next-line typescript/no-misused-spread
    return { ...this, token: "…", heartbeatUrl: this.heartbeatUrl && "…" };
  }
  [inspect.custom](): object {
    return this.toJSON();
  }
}

/** One copied from the console before these names were written in camelCase says `credential_id`. */
function ownerKeys(written: string): OwnerKey[] {
  const keys = JSON.parse(written) as (Partial<OwnerKey> & {
    credential_id?: string;
    spki: string;
  })[];
  return keys.map((k) => ({ credentialId: k.credentialId ?? k.credential_id ?? "", spki: k.spki }));
}

export function fromEnv(env: Record<string, string | undefined> = process.env): Config {
  const need = (name: string): string => {
    const value = env[name];
    if (value === undefined) throw new Error(`${name} is not set`);
    return value;
  };
  const on = (name: string, otherwise: boolean): boolean => {
    const text = (env[name] ?? String(otherwise)).trim().toLowerCase();
    if (text !== "true" && text !== "false") throw new Error(`${name} must be true or false`);
    return text === "true";
  };
  const bytes = Number(env.PACKAGE_MEMORY_BYTES ?? 1 << 30);
  if (!Number.isSafeInteger(bytes) || bytes <= 0)
    throw new Error("PACKAGE_MEMORY_BYTES must be a number of bytes");
  return new Config({
    data: need("DATA_DIR"),
    url: need("CONSOLE_URL").replace(/\/+$/, ""),
    token: need("ENGINE_TOKEN"),
    // [{"credentialId": "...", "spki": "..."}], copied from the console by a human.
    owner: ownerKeys(env.OWNER_KEYS ?? "[]"),
    rpId: need("RP_ID"),
    origin: need("CONSOLE_ORIGIN"),
    trading: on("TRADING_ENABLED", false),
    heartbeatUrl: env.HEARTBEAT_URL ?? "",
    packageBytes: bytes,
  });
}
