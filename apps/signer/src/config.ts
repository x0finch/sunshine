// Everything the signer trusts comes from its deploy config and secrets, never from the item
// store: the human's passkey and its egress IPs. Strategies are registered at run time, each by
// a passkey-signed registration the signer verifies itself (registration.ts).
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { spkiToCose } from "./passkey.ts";
import type { PasskeyConfig } from "./passkey.ts";

interface ConfigFile {
  /**
   * As the console's passkey page shows it: credentialId and publicKeySpki. Absent on the
   * first deploy, before a passkey exists: the signer then runs and refuses every approval.
   */
  passkey?: { credentialId: string; publicKeySpki: string; rpId: string; origin: string };
  /** How long an approved item waits before it is placed; default 10. Only a deploy changes it. */
  approval_hold_seconds?: number;
  /**
   * The addresses the signer reaches OKX from. A key added to the key library must be bound to
   * exactly these; absent, only a key bound to no IP is taken.
   */
  egress_ips?: string[];
}

export interface SignerConfig {
  /** Null until the human's passkey is configured: every approval is then refused. */
  passkey: PasskeyConfig | null;
  holdMs: number;
  /** Null when not configured: then only a key bound to no IP enters the key library. */
  egressIps: string[] | null;
}

export function loadConfig(path: string): SignerConfig {
  return parseConfig(readFileSync(path, "utf8"));
}

/**
 * The config on Fly, from the environment, with no file and no volume: APPROVAL_PASSKEY, the same JSON the engine takes, as the console's passkey page
 * shows it, and SIGNER_EGRESS_IPS, the signer's egress addresses separated by commas.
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

export function parseConfig(text: string): SignerConfig {
  const file = JSON.parse(text) as ConfigFile;
  if (file.passkey !== undefined) {
    for (const field of ["credentialId", "publicKeySpki", "rpId", "origin"] as const) {
      if (!file.passkey[field]) throw new Error(`passkey.${field} is missing`);
    }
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
    holdMs: hold * 1000,
    egressIps: egressIps(file.egress_ips),
  };
}

/**
 * The console's base URL from CONSOLE_URL, for the link in the pending-order message; null when
 * unset or not an http(s) URL, and the message then goes out without it.
 */
export function consoleUrl(value: string | undefined): string | null {
  const url = value?.trim().replace(/\/+$/, "") ?? "";
  return /^https?:\/\/[^\s/]+/.test(url) ? url : null;
}
