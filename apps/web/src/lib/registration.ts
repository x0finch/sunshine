// Builds a human's decision to put a strategy live or take it off. The browser recomputes the
// configuration hash from what it shows, so a server that shows one configuration and asks to
// approve another is caught here. Format: contracts/schemas/registration.schema.json.
import { itemHash } from "./item-hash";

export interface StrategyRow {
  id: string;
  subaccount: string;
  strategy_path: string;
  config_path: string;
  config: Record<string, unknown>;
  configHash: string;
  itemPublicKey: string | null;
  enabled: boolean;
  running: boolean;
}

export interface Registration {
  id: string;
  body: {
    version: 1;
    type: "strategy_registration";
    action: "enable" | "disable";
    strategy: string;
    subaccount: string;
    item_public_key: string;
    config_hash: string;
    nonce: string;
    expires_at: string;
  };
}

export function configHash(s: StrategyRow): Promise<string> {
  return itemHash({
    strategy_path: s.strategy_path,
    config_path: s.config_path,
    config: s.config,
    subaccount: s.subaccount,
  });
}

export async function buildRegistration(
  s: StrategyRow,
  action: "enable" | "disable",
  now = new Date(),
): Promise<Registration> {
  if (s.itemPublicKey === null) throw new Error("the supervisor has not made its item key yet");
  const hash = await configHash(s);
  if (hash !== s.configHash) throw new Error("configuration hash does not match what is shown");
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const body: Registration["body"] = {
    version: 1,
    type: "strategy_registration",
    action,
    strategy: s.id,
    subaccount: s.subaccount,
    item_public_key: s.itemPublicKey,
    config_hash: hash,
    nonce,
    expires_at: new Date(now.getTime() + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  return { id: await itemHash(body), body };
}
