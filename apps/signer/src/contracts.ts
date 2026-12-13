// Checks for the contract records: each is the schema plus the rules a schema cannot express.
// Must refuse exactly what apps/engine/src/arb/items/contracts.py refuses; contracts/vectors
// keeps the two in step.
import { createHash } from "node:crypto";
import { bodyHash } from "./codec.ts";
import { errors, validator } from "./schema.ts";

export const MAX_BUNDLE_BYTES = 1_048_576;

/** A strategy's description (manifest.schema.json): with code it is hosted, without remote. */
export interface Manifest {
  version: 2;
  type: "strategy_manifest";
  id: string;
  title: string;
  description: string;
  code?: { hash: string; entry: string };
}

export interface CodeBundle {
  version: 1;
  type: "code_bundle";
  files: Record<string, string>;
}

export interface Enable {
  version: 3;
  type: "strategy_registration";
  action: "enable";
  strategy: string;
  /** Chosen by the human who signs it: where the strategy's orders go. */
  env: "demo" | "live";
  manifest: Manifest;
  /** Library key ids: the trade key the signer holds, the read-only key the supervisor holds. */
  keys: { trade: string; read: string };
  /** The venue uid of the subaccount both keys belong to. */
  subaccount_uid: string;
  item_public_key: string;
  nonce: string;
  expires_at: string;
}

export interface Disable {
  version: 3;
  type: "strategy_registration";
  action: "disable";
  strategy: string;
  manifest_hash: string;
  nonce: string;
  expires_at: string;
}

export type RegistrationBody = Enable | Disable;

const isManifestSchema = validator<Manifest>("manifest");
const isBundleSchema = validator<CodeBundle>("code_bundle");
const isRegistrationSchema = validator<{ id: string; body: RegistrationBody }>("registration.v3");
const isOrderRequestSchema = validator("order_request");

/** Hosted strategies bring code that runs on the service; remote ones send order requests. */
export const isHosted = (m: Manifest): boolean => m.code !== undefined;

/** A passkey-approved resume of the engine's trading state or of the signer (resume.schema.json). */
export type ResumeBody =
  | {
      version: 1;
      type: "resume";
      target: "engine";
      strategy: string;
      from: "HALTED" | "REDUCING";
      seen: string;
      nonce: string;
      expires_at: string;
    }
  | {
      version: 1;
      type: "resume";
      target: "signer";
      from: "tighten_only";
      seen: string;
      nonce: string;
      expires_at: string;
    };
const isResumeSchema = validator<{ id: string; body: ResumeBody }>("resume");

/** Empty when the resume request is well formed and its id is its body's hash. */
export function resumeProblems(r: unknown): string[] {
  if (!isResumeSchema(r)) return [errors(isResumeSchema)];
  return bodyHash({ ...r.body }) === r.id ? [] : ["id: not the hash of the body"];
}

/**
 * A human's passkey-signed pause or resume of one strategy's new positions, or a close of all it
 * holds (pause_request.schema.json).
 */
export interface PauseRequestBody {
  version: 1;
  type: "pause_request";
  strategy: string;
  action: "pause" | "resume" | "close";
  nonce: string;
  expires_at: string;
}
const isPauseRequestSchema = validator<{ id: string; body: PauseRequestBody }>("pause_request");

/** Empty when the pause request is well formed and its id is its body's hash. */
export function pauseRequestProblems(r: unknown): string[] {
  if (!isPauseRequestSchema(r)) return [errors(isPauseRequestSchema)];
  return bodyHash({ ...r.body }) === r.id ? [] : ["id: not the hash of the body"];
}

/** The risk gate's limits a human may set below their caps in config/risk.yaml. */
export const TUNABLE = [
  "max_leverage",
  "max_open_cycles_per_day",
  "max_orders_per_day",
  "max_sell_discount_to_mark",
  "max_buy_premium_to_mark",
] as const;
export type Tunable = (typeof TUNABLE)[number];

/** A human's change to one limit of one live strategy (limit_change.schema.json). */
export interface LimitChangeBody {
  version: 2;
  type: "limit_change";
  strategy: string;
  limit: Tunable;
  value: string;
  nonce: string;
  expires_at: string;
}
const isLimitChangeSchema = validator<{ id: string; body: LimitChangeBody }>("limit_change");

/** Empty when the limit change is well formed and its id is its body's hash. */
export function limitChangeProblems(r: unknown): string[] {
  if (!isLimitChangeSchema(r)) return [errors(isLimitChangeSchema)];
  return bodyHash({ ...r.body }) === r.id ? [] : ["id: not the hash of the body"];
}

export const manifestHash = (m: Manifest): string => bodyHash({ ...m });
export const bundleHash = (b: CodeBundle): string => bodyHash({ ...b });

/** Empty when the manifest is approvable as far as its own text goes. */
export function manifestProblems(m: unknown): string[] {
  return isManifestSchema(m) ? [] : [errors(isManifestSchema)];
}

export function bundleProblems(b: unknown): string[] {
  if (!isBundleSchema(b)) return [errors(isBundleSchema)];
  const size = Object.values(b.files).reduce((n, t) => n + Buffer.byteLength(t, "utf8"), 0);
  return size > MAX_BUNDLE_BYTES ? [`files: ${size} bytes, more than ${MAX_BUNDLE_BYTES}`] : [];
}

/** Empty when the registration is well formed and its id is its body's hash. */
export function registrationProblems(r: unknown): string[] {
  if (!isRegistrationSchema(r)) return [errors(isRegistrationSchema)];
  const problems: string[] = [];
  if (bodyHash({ ...r.body }) !== r.id) problems.push("id: not the hash of the body");
  if (r.body.action === "enable") {
    if (r.body.manifest.id !== r.body.strategy) {
      problems.push("strategy: differs from the manifest's id");
    }
    if (r.body.keys.trade === r.body.keys.read) problems.push("keys: one key as both");
  }
  return problems;
}

/**
 * Why an enable's `subaccount_uid` is not its strategy's to use, or null. `held` is what the
 * reader itself holds: the uid of each strategy enabled now. A uid is the account the venue
 * holds positions in, so two strategies on one uid would each see the other's positions.
 */
export function subaccountUidProblem(
  enable: Pick<Enable, "strategy" | "subaccount_uid">,
  held: Readonly<Record<string, string>>,
): string | null {
  for (const [name, uid] of Object.entries(held)) {
    if (name !== enable.strategy && uid === enable.subaccount_uid) {
      return `subaccount uid ${uid} belongs to ${name}`;
    }
  }
  return null;
}

/** An envelope as library_key.schema.json defines it. */
export interface LibraryEnvelope {
  recipient: "signer" | "supervisor";
  epk: string;
  iv: string;
  ct: string;
}

export interface LibraryKeyAdd {
  version: 1;
  type: "library_key";
  action: "add";
  venue: "okx";
  key_id: string;
  recipient: "signer" | "supervisor";
  envelope: string;
  nonce: string;
  expires_at: string;
}

export interface LibraryKeyRemove {
  version: 1;
  type: "library_key";
  action: "remove";
  key_id: string;
  recipient: "signer" | "supervisor";
  nonce: string;
  expires_at: string;
}

export type LibraryKeyRequest =
  | { id: string; body: LibraryKeyAdd; envelope: LibraryEnvelope }
  | { id: string; body: LibraryKeyRemove };

const isLibraryKeySchema = validator<LibraryKeyRequest>("library_key");

/** A library key's id; its first 12 digits are the fingerprint both holders show. */
export const keyId = (apiKey: string): string =>
  createHash("sha256").update(apiKey, "utf8").digest("hex");

/**
 * Empty when the add or remove is well formed as far as the record goes. What only the
 * recipient can check comes after: the passkey over the id, expiry, the id not used before,
 * and, for an add, `openedKeyProblem` once the envelope is open.
 */
export function libraryKeyProblems(r: unknown): string[] {
  if (!isLibraryKeySchema(r)) return [errors(isLibraryKeySchema)];
  const problems: string[] = [];
  if (bodyHash({ ...r.body }) !== r.id) problems.push("id: not the hash of the body");
  if ("envelope" in r && r.body.action === "add") {
    if (bodyHash({ ...r.envelope }) !== r.body.envelope) {
      problems.push("envelope: not the hash the body names");
    }
    if (r.envelope.recipient !== r.body.recipient) {
      problems.push("envelope: sealed to another recipient than the body names");
    }
  }
  return problems;
}

/** Why an opened add is not the key the human signed for, or null. */
export function openedKeyProblem(body: LibraryKeyAdd, apiKey: string): string | null {
  return keyId(apiKey) === body.key_id
    ? null
    : "key_id: not the hash of the API key in the envelope";
}

/** What a holder reports about a library key (library_status.schema.json). */
export interface LibraryStatus {
  version: 1;
  type: "library_status";
  key_id: string;
  holder: "signer" | "supervisor";
  venue: "okx";
  state: "stored" | "refused" | "venue_refused" | "removed";
  reason: string | null;
  checked_at: string;
  request: string;
  reported: {
    uid: string;
    is_main: boolean;
    perm: string[];
    ip: string[];
    okx_label: string;
    acct_type: string;
    /** The environment whose endpoint answered; absent before 2026-12-12. */
    env?: "demo" | "live";
  } | null;
  bound: { strategy: string } | null;
}

const isLibraryStatusSchema = validator<LibraryStatus>("library_status");

/** Empty when a holder's report about a library key is well formed; the schema says it all. */
export function libraryStatusProblems(s: unknown): string[] {
  return isLibraryStatusSchema(s) ? [] : [errors(isLibraryStatusSchema)];
}

export function orderRequestProblems(r: unknown): string[] {
  return isOrderRequestSchema(r) ? [] : [errors(isOrderRequestSchema)];
}

/** The schema alone, for vectors that say which rules refuse a case. */
export const schemaAccepts = {
  manifest: (m: unknown) => isManifestSchema(m),
  code_bundle: (b: unknown) => isBundleSchema(b),
  "registration.v3": (r: unknown) => isRegistrationSchema(r),
  resume: (r: unknown) => isResumeSchema(r),
  pause_request: (r: unknown) => isPauseRequestSchema(r),
  limit_change: (r: unknown) => isLimitChangeSchema(r),
  library_key: (r: unknown) => isLibraryKeySchema(r),
};
