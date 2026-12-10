// Checks for the version 2 contract records: each is the schema plus the rules a schema cannot
// express. Must refuse exactly what apps/engine/src/arb/items/contracts.py refuses;
// contracts/vectors keeps the two in step.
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

export function orderRequestProblems(r: unknown): string[] {
  return isOrderRequestSchema(r) ? [] : [errors(isOrderRequestSchema)];
}

/** The schema alone, for vectors that say which rules refuse a case. */
export const schemaAccepts = {
  manifest: (m: unknown) => isManifestSchema(m),
  code_bundle: (b: unknown) => isBundleSchema(b),
  "registration.v2": (r: unknown) => isRegistrationV2Schema(r),
  resume: (r: unknown) => isResumeSchema(r),
};
