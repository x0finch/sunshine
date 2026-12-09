// A human's decision to put a strategy live or take it off. The signer registers a strategy's
// item key only from one of these, verified with the human's passkey: a row in the item store
// alone never makes it trust a key. Version 2 carries the whole manifest, whose hash the signer
// computes itself; version 1 stays accepted until the console and engine have switched.
import { bodyHash } from "./codec.ts";
import type { Body } from "./codec.ts";
import {
  manifestHash,
  registrationV2Problems,
  tradeSlots,
  type Manifest,
  type RegistrationV2Body,
} from "./contracts.ts";
import { verifyApproval } from "./passkey.ts";
import type { PasskeyConfig } from "./passkey.ts";
import type { StoredRegistration } from "./ports.ts";
import type { Limits } from "./rules.ts";
import { errors, isRegistration } from "./schema.ts";

export interface RegistrationV1Body {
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

/** What the signer takes from a verified registration of either version. */
export type Decision =
  | {
      action: "enable";
      strategy: string;
      subaccount: string;
      publicKey: string;
      limits: Limits | null;
      /** Version 2 only. */
      manifest: Manifest | null;
      manifestHash: string | null;
      /** What the Telegram confirmation names: the configuration hash, or the manifest's. */
      hash: string;
      expiresAt: string;
    }
  | {
      action: "disable";
      strategy: string;
      /** Version 1 names the subaccount; version 2 the manifest hash it takes off. */
      subaccount: string | null;
      manifestHash: string | null;
      hash: string | null;
      expiresAt: string;
    };

/** The longest an approval may stay usable, so an old one cannot be replayed later. */
export const MAX_LIFETIME_MS = 15 * 60 * 1000;

export type RegistrationCheck = { ok: true; decision: Decision } | { ok: false; reason: string };

/** A manifest's limits in the form the rules read. */
export function manifestLimits(m: Manifest): Limits {
  return { ...m.limits };
}

function decide(body: RegistrationV1Body | RegistrationV2Body): Decision {
  if (body.version === 1) {
    return body.action === "enable"
      ? {
          action: "enable",
          strategy: body.strategy,
          subaccount: body.subaccount,
          publicKey: body.item_public_key,
          limits: body.limits ?? null,
          manifest: null,
          manifestHash: null,
          hash: body.config_hash,
          expiresAt: body.expires_at,
        }
      : {
          action: "disable",
          strategy: body.strategy,
          subaccount: body.subaccount,
          manifestHash: null,
          hash: body.config_hash,
          expiresAt: body.expires_at,
        };
  }
  if (body.action === "enable") {
    const hash = manifestHash(body.manifest);
    return {
      action: "enable",
      strategy: body.strategy,
      subaccount: body.manifest.subaccount,
      publicKey: body.item_public_key,
      limits: manifestLimits(body.manifest),
      manifest: body.manifest,
      manifestHash: hash,
      hash,
      expiresAt: body.expires_at,
    };
  }
  return {
    action: "disable",
    strategy: body.strategy,
    subaccount: null,
    manifestHash: body.manifest_hash,
    hash: body.manifest_hash,
    expiresAt: body.expires_at,
  };
}

function formProblem(r: StoredRegistration): string | null {
  const record = { id: r.id, body: r.body };
  const version = (r.body as { version?: unknown } | null)?.version;
  if (version === 2) {
    const problems = registrationV2Problems(record);
    return problems.length === 0 ? null : `schema: ${problems.join("; ")}`;
  }
  if (!isRegistration(record)) return `schema: ${errors(isRegistration)}`;
  if (bodyHash(r.body as Body) !== r.id) return "id does not match";
  return null;
}

export async function checkRegistration(
  r: StoredRegistration,
  passkey: PasskeyConfig,
  now: Date,
): Promise<RegistrationCheck> {
  const problem = formProblem(r);
  if (problem !== null) return { ok: false, reason: problem };
  const body = r.body as RegistrationV1Body | RegistrationV2Body;
  const expires = Date.parse(body.expires_at);
  if (expires <= now.getTime()) return { ok: false, reason: "expired" };
  if (expires - now.getTime() > MAX_LIFETIME_MS) return { ok: false, reason: "expires too late" };
  if (!(await verifyApproval(r.id, r.assertion, passkey))) {
    return { ok: false, reason: "passkey did not verify" };
  }
  return { ok: true, decision: decide(body) };
}

/** Trade slots of a registered strategy's manifest; null for one registered by version 1. */
export const slotsOf = (manifest: Manifest | null | undefined): string[] | null =>
  manifest == null ? null : tradeSlots(manifest);
