// Everything the signer trusts comes from its deploy config and secrets, never from the item
// store: the human's passkey, each strategy's key and subaccount, and the rules.
import { readFileSync } from "node:fs";
import { publicKeyFromHex } from "./codec.ts";
import type { PasskeyConfig } from "./passkey.ts";
import type { Rules } from "./rules.ts";
import type { StrategyConfig } from "./signer.ts";
import type { Env } from "./types.ts";

interface ConfigFile {
  env: Env;
  passkey: PasskeyConfig;
  rules: Rules;
  strategies: Record<string, { publicKey: string; subaccount: string }>;
}

export interface SignerConfig {
  env: Env;
  passkey: PasskeyConfig;
  rules: Rules;
  strategies: Map<string, StrategyConfig>;
}

export function loadConfig(path: string): SignerConfig {
  const file = JSON.parse(readFileSync(path, "utf8")) as ConfigFile;
  if (file.env !== "preview" && file.env !== "release")
    throw new Error(`bad env ${String(file.env)}`);
  for (const field of ["credentialId", "publicKey", "rpId", "origin"] as const) {
    if (!file.passkey?.[field]) throw new Error(`passkey.${field} is missing`);
  }
  const strategies = new Map<string, StrategyConfig>();
  for (const [name, s] of Object.entries(file.strategies)) {
    strategies.set(name, { publicKey: publicKeyFromHex(s.publicKey), subaccount: s.subaccount });
  }
  return { env: file.env, passkey: file.passkey, rules: file.rules, strategies };
}
