// Checks for the contract records: each is the schema plus the rules a schema cannot express.
// Must refuse exactly what apps/engine/src/arb/items/contracts.py refuses; contracts/vectors
// keeps the two in step.
import { createHash } from "node:crypto";
import { bodyHash } from "./codec.ts";
import { errors, validator } from "./schema.ts";

export const MAX_BUNDLE_BYTES = 1_048_576;

export interface KeySlot {
  slot: string;
  venue: "okx";
  permission: "trade" | "read";
}

export interface ManifestLimits {
  instruments: string[];
  max_size: string;
  price_band: string;
  max_orders_per_day: number;
  max_open_contracts: string;
  max_notional: string;
}

export interface Manifest {
  version: 1;
  type: "strategy_manifest";
  id: string;
  title: string;
  description: string;
  mode: "hosted" | "remote";
  subaccount: string;
  /** The venue's uid of that subaccount; a key whose uid differs is refused. */
  subaccount_uid: string;
  code?: { hash: string; entry: string };
  settings_hash?: string;
  risk: { name: string; hash: string };
  keys: KeySlot[];
  limits: ManifestLimits;
  hosts: string[];
  previous: string | null;
}

export interface CodeBundle {
  version: 1;
  type: "code_bundle";
  files: Record<string, string>;
}

export interface EnableV2 {
  version: 2;
  type: "strategy_registration";
  action: "enable";
  strategy: string;
  /** Chosen by the human who signs it: where the strategy's orders go. */
  env: "demo" | "live";
  manifest: Manifest;
  item_public_key: string;
  nonce: string;
  expires_at: string;
}

export interface DisableV2 {
  version: 2;
  type: "strategy_registration";
  action: "disable";
  strategy: string;
  manifest_hash: string;
  nonce: string;
  expires_at: string;
}

export type RegistrationV2Body = EnableV2 | DisableV2;

const isManifestSchema = validator<Manifest>("manifest");
const isBundleSchema = validator<CodeBundle>("code_bundle");
const isRegistrationV2Schema = validator<{ id: string; body: RegistrationV2Body }>(
  "registration.v2",
);
const isOrderRequestSchema = validator("order_request");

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

/** A human's passkey-signed request to close one strategy's positions now (close_request.schema.json). */
export interface CloseRequestBody {
  version: 1;
  type: "close_request";
  strategy: string;
  positions: { instrument: string; side: "long" | "short"; contracts: string }[];
  nonce: string;
  expires_at: string;
}
const isCloseRequestSchema = validator<{ id: string; body: CloseRequestBody }>("close_request");

/**
 * Empty when the close request is well formed and its id is its body's hash. Beyond the schema:
 * each instrument once, and no position of zero contracts.
 */
export function closeRequestProblems(r: unknown): string[] {
  if (!isCloseRequestSchema(r)) return [errors(isCloseRequestSchema)];
  if (bodyHash({ ...r.body }) !== r.id) return ["id: not the hash of the body"];
  const instruments = r.body.positions.map((p) => p.instrument);
  if (new Set(instruments).size !== instruments.length) return ["positions: an instrument repeats"];
  if (r.body.positions.some((p) => /^0(\.0*)?$/.test(p.contracts))) {
    return ["positions: zero contracts"];
  }
  return [];
}

/** A human's passkey-signed pause or resume of one strategy's new positions (pause_request.schema.json). */
export interface PauseRequestBody {
  version: 1;
  type: "pause_request";
  strategy: string;
  action: "pause" | "resume";
  nonce: string;
  expires_at: string;
}
const isPauseRequestSchema = validator<{ id: string; body: PauseRequestBody }>("pause_request");

/** Empty when the pause request is well formed and its id is its body's hash. */
export function pauseRequestProblems(r: unknown): string[] {
  if (!isPauseRequestSchema(r)) return [errors(isPauseRequestSchema)];
  return bodyHash({ ...r.body }) === r.id ? [] : ["id: not the hash of the body"];
}

/** The manifest's numeric limits, the ones a human may tune below the approved value (#72). */
export const TUNABLE = [
  "max_size",
  "price_band",
  "max_orders_per_day",
  "max_open_contracts",
  "max_notional",
] as const;
export type Tunable = (typeof TUNABLE)[number];

/** A human's change to one limit of one live strategy (limit_change.schema.json). */
export interface LimitChangeBody {
  version: 1;
  type: "limit_change";
  strategy: string;
  manifest: string;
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

export const tradeSlots = (m: Manifest): string[] =>
  m.keys.filter((k) => k.permission === "trade").map((k) => k.slot);
export const readSlots = (m: Manifest): string[] =>
  m.keys.filter((k) => k.permission === "read").map((k) => k.slot);

/** Empty when the manifest is approvable as far as its own text goes. */
export function manifestProblems(m: unknown): string[] {
  if (!isManifestSchema(m)) return [errors(isManifestSchema)];
  const slots = m.keys.map((k) => k.slot);
  return new Set(slots).size === slots.length ? [] : ["keys: slot names repeat"];
}

export function bundleProblems(b: unknown): string[] {
  if (!isBundleSchema(b)) return [errors(isBundleSchema)];
  const size = Object.values(b.files).reduce((n, t) => n + Buffer.byteLength(t, "utf8"), 0);
  return size > MAX_BUNDLE_BYTES ? [`files: ${size} bytes, more than ${MAX_BUNDLE_BYTES}`] : [];
}

/** Empty when the registration is well formed and its id is its body's hash. */
export function registrationV2Problems(r: unknown): string[] {
  if (!isRegistrationV2Schema(r)) return [errors(isRegistrationV2Schema)];
  const problems: string[] = [];
  if (bodyHash({ ...r.body }) !== r.id) problems.push("id: not the hash of the body");
  if (r.body.action === "enable") {
    problems.push(...manifestProblems(r.body.manifest).map((p) => `manifest/${p}`));
    if (r.body.manifest.id !== r.body.strategy) {
      problems.push("strategy: differs from the manifest's id");
    }
  }
  return problems;
}

/**
 * Why an enable's `subaccount_uid` is not its strategy's to use, or null. `held` is what the
 * reader itself holds: the manifest last approved for each strategy, live or taken off. A uid is
 * the account every key check compares with, so two strategies on one uid would share keys and
 * positions whatever their subaccount names; a new version keeps the uid its strategy was
 * approved on.
 */
export function subaccountUidProblem(
  manifest: Manifest,
  held: Readonly<Record<string, Manifest>>,
): string | null {
  const { subaccount_uid: uid, id: strategy } = manifest;
  const own = Object.hasOwn(held, strategy) ? held[strategy] : undefined;
  if (own !== undefined && own.subaccount_uid !== uid) {
    return `${strategy} trades in subaccount uid ${own.subaccount_uid}; a new subaccount is a new strategy`;
  }
  for (const [name, other] of Object.entries(held)) {
    if (name !== strategy && other.subaccount_uid === uid) {
      return `subaccount uid ${uid} belongs to ${name}`;
    }
  }
  return null;
}

/** An envelope as library_key.schema.json defines it (the format of key request version 2). */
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

export interface KeyBindingBody {
  version: 1;
  type: "key_binding";
  strategy: string;
  subaccount: string;
  subaccount_uid: string;
  /** Hash of the approved manifest whose slots these are. */
  manifest: string;
  /** Slot name to library key id. */
  keys: Record<string, string>;
  nonce: string;
  expires_at: string;
}

const isKeyBindingSchema = validator<{ id: string; body: KeyBindingBody }>("key_binding");

/**
 * Empty when the binding is well formed as far as the record goes. One key fills one slot, so a
 * key is never in use under two names.
 */
export function keyBindingProblems(b: unknown): string[] {
  if (!isKeyBindingSchema(b)) return [errors(isKeyBindingSchema)];
  const problems: string[] = [];
  if (bodyHash({ ...b.body }) !== b.id) problems.push("id: not the hash of the body");
  const keys = Object.values(b.body.keys);
  if (new Set(keys).size !== keys.length) problems.push("keys: one key in two slots");
  return problems;
}

/** Why a binding is not for `manifest`, the one the reader holds as approved, or null. */
export function bindingManifestProblem(body: KeyBindingBody, manifest: Manifest): string | null {
  if (body.manifest !== manifestHash(manifest)) return "manifest: not the approved manifest";
  const own = {
    strategy: manifest.id,
    subaccount: manifest.subaccount,
    subaccount_uid: manifest.subaccount_uid,
  } as const;
  for (const field of ["strategy", "subaccount", "subaccount_uid"] as const) {
    if (body[field] !== own[field]) return `${field}: not the manifest's`;
  }
  const slots = new Set(manifest.keys.map((k) => k.slot));
  for (const slot of Object.keys(body.keys).sort()) {
    if (!slots.has(slot)) return `keys: ${slot} is not a slot of the manifest`;
  }
  return null;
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
  bound: { strategy: string; slot: string } | null;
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
  "registration.v2": (r: unknown) => isRegistrationV2Schema(r),
  resume: (r: unknown) => isResumeSchema(r),
  close_request: (r: unknown) => isCloseRequestSchema(r),
  pause_request: (r: unknown) => isPauseRequestSchema(r),
  limit_change: (r: unknown) => isLimitChangeSchema(r),
  library_key: (r: unknown) => isLibraryKeySchema(r),
  key_binding: (b: unknown) => isKeyBindingSchema(b),
};
