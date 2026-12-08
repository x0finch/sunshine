// A human's decision to put a strategy live or take it off. The signer registers a strategy's
// item key only from one of these, verified with the human's passkey: a row in the item store
// alone never makes it trust a key.
import { bodyHash } from "./codec.ts";
import type { Body } from "./codec.ts";
import { verifyApproval } from "./passkey.ts";
import type { PasskeyConfig } from "./passkey.ts";
import type { StoredRegistration } from "./ports.ts";
import type { Limits } from "./rules.ts";
import { errors, isRegistration } from "./schema.ts";

export interface RegistrationBody {
  version: 1;
  type: "strategy_registration";
  action: "enable" | "disable";
  strategy: string;
  subaccount: string;
  item_public_key: string;
  config_hash: string;
  nonce: string;
  expires_at: string;
  /** Optional; only narrows the deploy rules. Applies to an enable; a disable drops it. */
  limits?: Limits;
}

/** The longest an approval may stay usable, so an old one cannot be replayed later. */
export const MAX_LIFETIME_MS = 15 * 60 * 1000;

export type RegistrationCheck =
  | { ok: true; body: RegistrationBody }
  | { ok: false; reason: string };

export async function checkRegistration(
  r: StoredRegistration,
  passkey: PasskeyConfig,
  now: Date,
): Promise<RegistrationCheck> {
  const record = { id: r.id, body: r.body };
  if (!isRegistration(record)) return { ok: false, reason: `schema: ${errors(isRegistration)}` };
  const body = r.body as RegistrationBody;
  if (bodyHash(body as unknown as Body) !== r.id) return { ok: false, reason: "id does not match" };
  const expires = Date.parse(body.expires_at);
  if (expires <= now.getTime()) return { ok: false, reason: "expired" };
  if (expires - now.getTime() > MAX_LIFETIME_MS) return { ok: false, reason: "expires too late" };
  if (!(await verifyApproval(r.id, r.assertion, passkey))) {
    return { ok: false, reason: "passkey did not verify" };
  }
  return { ok: true, body };
}
