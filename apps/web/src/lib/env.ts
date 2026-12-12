// Where a strategy trades: OKX demo trading or real funds. The human chooses it when signing an
// enable (contracts/schemas/registration.v2.schema.json); a key's holder detects a library key's.

export type Env = "demo" | "live";

export const ENVS: readonly Env[] = ["demo", "live"];

export const ENV_LABEL: Record<Env, string> = { demo: "模拟盘", live: "实盘" };

/**
 * An environment as some record names it. Items written before 2026-12-11 say preview or
 * release; a strategy enabled before the choice existed names none and ran on demo.
 */
export function envOf(value: unknown): Env {
  return value === "live" || value === "release" ? "live" : "demo";
}

/** A library key's environment as its holder reported it; null until the holder has said. */
export const reportedEnv = (value: unknown): Env | null =>
  value === "live" || value === "demo" ? value : null;
