// What a human sets on the machine. No strategy, agent or page reaches any of it.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";

/** The owner's passkey, as the console's page 用户 shows it. */
export interface OwnerKey {
  credential_id: string;
  spki: string;
}

/** How fast it goes, in seconds; what the engine does does not depend on it. */
export const PACE = {
  sync: 1.5,
  poll: 2,
  /** The longest a strategy may take over one call. */
  call: 60,
  load: 60,
  /** How long the owner is kept waiting for what a command came to. */
  command: 15,
};

interface Settings {
  data: string;
  url: string;
  token: string;
  owner: OwnerKey[];
  rpId: string;
  origin: string;
  demo?: boolean;
  trading?: boolean;
  /** Where an exchange is really found; only a rehearsal points it at a stand-in. */
  standIns?: Record<string, string>;
  heartbeatUrl?: string;
  /** Package code without the kernel's confinement: for a test on a machine that refuses it. */
  unconfined?: boolean;
  /** The most memory a package's process may take. */
  packageBytes?: number;
  pace?: typeof PACE;
}

export class Config {
  readonly data: string;
  readonly url: string;
  readonly token: string;
  readonly owner: readonly OwnerKey[];
  readonly rpId: string;
  readonly origin: string;
  readonly demo: boolean;
  readonly trading: boolean;
  readonly standIns: Record<string, string>;
  readonly heartbeatUrl: string;
  readonly unconfined: boolean;
  readonly packageBytes: number;
  readonly pace: typeof PACE;

  constructor(s: Settings) {
    this.data = s.data;
    this.url = s.url;
    this.token = s.token;
    this.owner = s.owner;
    this.rpId = s.rpId;
    this.origin = s.origin;
    this.demo = s.demo ?? true;
    this.trading = s.trading ?? false;
    this.standIns = s.standIns ?? {};
    this.heartbeatUrl = s.heartbeatUrl ?? "";
    this.unconfined = s.unconfined ?? false;
    this.packageBytes = s.packageBytes ?? 1 << 30;
    this.pace = s.pace ?? PACE;
    if (!this.demo && this.unconfined)
      throw new Error("live trading never runs package code unconfined");
    if (!this.demo && Object.keys(this.standIns).length)
      throw new Error("live trading never talks to a stand-in for the exchange");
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
    // [{"credential_id": "...", "spki": "..."}], copied from the console by a human.
    owner: JSON.parse(env.OWNER_KEYS ?? "[]") as OwnerKey[],
    rpId: need("RP_ID"),
    origin: need("CONSOLE_ORIGIN"),
    demo: on("DRY_RUN", true),
    trading: on("TRADING_ENABLED", false),
    standIns: JSON.parse(env.STAND_INS ?? "{}") as Record<string, string>,
    heartbeatUrl: env.HEARTBEAT_URL ?? "",
    unconfined: on("UNCONFINED", false),
    packageBytes: bytes,
  });
}
