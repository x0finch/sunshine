// A human's decision to put a strategy live or take it off. The signer registers a strategy's
// item key only from one of these, verified with the human's passkey: a row in the item store
// alone never makes it trust a key. It carries the whole manifest, whose hash the signer
// computes itself. Version 1, which named only a configuration hash, is retired.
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

/** What the signer takes from a verified registration. */
export type Decision =
  | {
      action: "enable";
      strategy: string;
      subaccount: string;
      publicKey: string;
      limits: Limits;
      manifest: Manifest;
      manifestHash: string;
      /** What the Telegram confirmation names: the manifest's hash. */
      hash: string;
      expiresAt: string;
    }
  | {
      action: "disable";
      strategy: string;
      /** The manifest hash it takes off. */
      manifestHash: string;
      hash: string;
      expiresAt: string;
    };

/** The longest an approval may stay usable, so an old one cannot be replayed later. */
export const MAX_LIFETIME_MS = 15 * 60 * 1000;

export type RegistrationCheck = { ok: true; decision: Decision } | { ok: false; reason: string };

/** A manifest's limits in the form the rules read. */
export function manifestLimits(m: Manifest): Limits {
  return { ...m.limits };
}

function decide(body: RegistrationV2Body): Decision {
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
    manifestHash: body.manifest_hash,
    hash: body.manifest_hash,
    expiresAt: body.expires_at,
  };
}

function formProblem(r: StoredRegistration): string | null {
  const record = { id: r.id, body: r.body };
  const version = (r.body as { version?: unknown } | null)?.version;
  if (version === 1) return "version 1 is retired: a strategy is registered by its manifest";
  const problems = registrationV2Problems(record);
  return problems.length === 0 ? null : `schema: ${problems.join("; ")}`;
}

export async function checkRegistration(
  r: StoredRegistration,
  passkey: PasskeyConfig,
  now: Date,
): Promise<RegistrationCheck> {
  const problem = formProblem(r);
  if (problem !== null) return { ok: false, reason: problem };
  const body = r.body as RegistrationV2Body;
  const expires = Date.parse(body.expires_at);
  if (expires <= now.getTime()) return { ok: false, reason: "expired" };
  if (expires - now.getTime() > MAX_LIFETIME_MS) return { ok: false, reason: "expires too late" };
  if (!(await verifyApproval(r.id, r.assertion, passkey))) {
    return { ok: false, reason: "passkey did not verify" };
  }
  return { ok: true, decision: decide(body) };
}

/** Trade slots of a registered strategy's manifest; null for one registered by the retired version 1. */
export const slotsOf = (manifest: Manifest | null | undefined): string[] | null =>
  manifest == null ? null : tradeSlots(manifest);
