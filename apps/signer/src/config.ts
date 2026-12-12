// Everything the signer trusts comes from its deploy config and secrets, never from the item
// store: the human's passkey and the rules. Strategies are registered at run time, each by a
// passkey-signed registration the signer verifies itself (registration.ts).
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { publicKeyFromHex } from "./codec.ts";
import { spkiToCose } from "./passkey.ts";
import type { PasskeyConfig } from "./passkey.ts";
import type { Rules } from "./rules.ts";
import type { StrategyConfig } from "./signer.ts";
import type { Env } from "./types.ts";

interface ConfigFile {
  /**
   * As the console's passkey page shows it: credentialId and publicKeySpki. Absent on the
   * first deploy, before a passkey exists: the signer then runs and refuses every approval.
   */
  passkey?: { credentialId: string; publicKeySpki: string; rpId: string; origin: string };
  /** An optional outer ceiling over every strategy's manifest limits. */
  rules?: Rules;
  /** How long an approved item waits before it is placed; default 10. Only a deploy changes it. */
  approval_hold_seconds?: number;
  /** Optional: strategies are normally registered by a human's passkey from the console. */
  strategies?: Record<
    string,
    { publicKey: string; subaccount: string; slots?: string[]; env?: Env }
  >;
  /**
   * The addresses the signer reaches OKX from. A key added to the key library must be bound to
   * exactly these; absent, every library add is refused.
   */
  egress_ips?: string[];
}

export interface SignerConfig {
  /** Null until the human's passkey is configured: every approval is then refused. */
  passkey: PasskeyConfig | null;
  rules: Rules;
  holdMs: number;
  strategies: Map<string, StrategyConfig>;
  /** Null when not configured: then no key enters the key library. */
  egressIps: string[] | null;
}

export function loadConfig(path: string): SignerConfig {
  return parseConfig(readFileSync(path, "utf8"));
}

/**
 * The config on Fly, from the environment, with no file and no volume: APPROVAL_PASSKEY, the same JSON the engine takes, as the console's passkey page
 * shows it, and SIGNER_EGRESS_IPS, the signer's egress addresses separated by commas. No rules:
 * every strategy's limits come from its passkey-approved manifest.
 */
export function configFromEnv(env: Record<string, string | undefined>): SignerConfig {
  const passkey = env.APPROVAL_PASSKEY ? JSON.parse(env.APPROVAL_PASSKEY) : undefined;
  const egress_ips = env.SIGNER_EGRESS_IPS ? env.SIGNER_EGRESS_IPS.split(",") : undefined;
  return parseConfig(JSON.stringify({ passkey, egress_ips }));
}

/** The configured egress addresses, or null for none; a value that is not an address stops the start. */
function egressIps(value: unknown): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw new Error("egress_ips must be a list of IP addresses");
  const ips = value.map((ip: unknown) => (typeof ip === "string" ? ip.trim() : ip));
  for (const ip of ips) {
    if (typeof ip !== "string" || isIP(ip) === 0) {
      throw new Error(`egress_ips: ${String(ip)} is not an IP address`);
    }
  }
  return ips.length === 0 ? null : [...new Set(ips as string[])];
}

/** A configured strategy's environment: demo unless the file says live. */
function envOf(name: string, env: unknown): Env {
  if (env === undefined || env === "demo") return "demo";
  if (env === "live") return "live";
  throw new Error(`strategies.${name}.env must be demo or live, not ${JSON.stringify(env)}`);
}

export function parseConfig(text: string): SignerConfig {
  const file = JSON.parse(text) as ConfigFile;
  if (file.passkey !== undefined) {
    for (const field of ["credentialId", "publicKeySpki", "rpId", "origin"] as const) {
      if (!file.passkey[field]) throw new Error(`passkey.${field} is missing`);
    }
  }
  const strategies = new Map<string, StrategyConfig>();
  for (const [name, s] of Object.entries(file.strategies ?? {})) {
    // Version 1 registered a strategy without trade slots; it is retired.
    if (!Array.isArray(s.slots) || s.slots.length === 0) {
      throw new Error(`strategies.${name}.slots is missing: version 1 is retired`);
    }
    strategies.set(name, {
      publicKey: publicKeyFromHex(s.publicKey),
      subaccount: s.subaccount,
      slots: s.slots,
      env: envOf(name, s.env),
    });
  }
  const hold = file.approval_hold_seconds ?? 10;
  if (typeof hold !== "number" || !Number.isFinite(hold) || hold < 0) {
    throw new Error(`approval_hold_seconds must be a number of seconds, not ${String(hold)}`);
  }
  let passkey: PasskeyConfig | null = null;
  if (file.passkey !== undefined) {
    const { publicKeySpki, ...rest } = file.passkey;
    passkey = { ...rest, publicKey: spkiToCose(publicKeySpki) };
  }
  return {
    passkey,
    rules: file.rules ?? {},
    holdMs: hold * 1000,
    strategies,
    egressIps: egressIps(file.egress_ips),
  };
}
