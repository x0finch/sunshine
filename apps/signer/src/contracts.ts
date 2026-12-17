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
  /** `hosts`: what the code reaches besides the venue; absent when nothing. */
  code?: { hash: string; entry: string; hosts?: string[] };
}

/** A data source's description (source_manifest.schema.json): code that only reads and reports. */
export interface SourceManifest {
  version: 1;
  type: "source_manifest";
  id: string;
  title: string;
  description: string;
  code: { hash: string; entry: string; hosts?: string[] };
  /** True when it is handed a read-only key, which its enable then names. */
  read_key?: boolean;
  /** At least one: read on this schedule, read again when looked at and older than this. */
  run: { every_secs?: number; max_age_secs?: number };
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
const isSourceManifestSchema = validator<SourceManifest>("source_manifest");
const isBundleSchema = validator<CodeBundle>("code_bundle");
const isRegistrationSchema = validator<{ id: string; body: RegistrationBody }>("registration.v3");
const isOrderRequestSchema = validator("order_request");

/** Hosted strategies bring code that runs on the service; remote ones send order requests. */
export const isHosted = (m: Manifest): boolean => m.code !== undefined;

/** The signing machine's state (contracts/signer_states.json), as it publishes it. */
export type SignerState = "normal" | "tighten_only" | "halted";

/**
 * The signer's state from the two facts it keeps: why the receipt chain did not match at the
 * last start, and why it tightened; each null when it did not.
 */
export function signerState(f: { halted: string | null; tightenOnly: string | null }): {
  state: SignerState;
  reason: string;
} {
  if (f.halted !== null) return { state: "halted", reason: f.halted };
  if (f.tightenOnly !== null) return { state: "tighten_only", reason: f.tightenOnly };
  return { state: "normal", reason: "" };
}

/**
 * A passkey-approved resume of the signer (resume.schema.json). The engine keeps no trading state
 * of its own, so the signer is the one target.
 */
export interface ResumeBody {
  version: 1;
  type: "resume";
  target: "signer";
  from: "tighten_only";
  seen: string;
  nonce: string;
  expires_at: string;
}
const isResumeSchema = validator<{ id: string; body: ResumeBody }>("resume");

/** Empty when the resume request is well formed and its id is its body's hash. */
export function resumeProblems(r: unknown): string[] {
  if (!isResumeSchema(r)) return [errors(isResumeSchema)];
  return bodyHash({ ...r.body }) === r.id ? [] : ["id: not the hash of the body"];
}

/**
 * A human's passkey-signed press of one strategy's command (command_request.schema.json): the
 * command's name and the button's callback data, as the strategy declared them, and the words
 * the human saw.
 */
export interface CommandRequestBody {
  version: 1;
  type: "command_request";
  strategy: string;
  command: string;
  data: string | null;
  text: string;
  nonce: string;
  expires_at: string;
}
const isCommandRequestSchema = validator<{ id: string; body: CommandRequestBody }>(
  "command_request",
);

/** Empty when the press is well formed and its id is its body's hash. */
export function commandRequestProblems(r: unknown): string[] {
  if (!isCommandRequestSchema(r)) return [errors(isCommandRequestSchema)];
  return bodyHash({ ...r.body }) === r.id ? [] : ["id: not the hash of the body"];
}

/**
 * A human's passkey-signed enable or disable of a data source (source_enable.schema.json), which
 * the supervisor verifies and holds. `strategy` is the source's id. An enable names `read_key`
 * and `subaccount_uid` exactly when the manifest says `read_key: true`; the schema keeps the two
 * together and the supervisor, holding the manifest, checks the rest.
 */
export type SourceEnableBody =
  | {
      version: 1;
      type: "source_enable";
      action: "enable";
      strategy: string;
      manifest_hash: string;
      env: "demo" | "live";
      read_key?: string;
      subaccount_uid?: string;
      nonce: string;
      expires_at: string;
    }
  | {
      version: 1;
      type: "source_enable";
      action: "disable";
      strategy: string;
      manifest_hash: string;
      nonce: string;
      expires_at: string;
    };
const isSourceEnableSchema = validator<{ id: string; body: SourceEnableBody }>("source_enable");

/** Empty when the enable or disable is well formed and its id is its body's hash. */
export function sourceEnableProblems(r: unknown): string[] {
  if (!isSourceEnableSchema(r)) return [errors(isSourceEnableSchema)];
  return bodyHash({ ...r.body }) === r.id ? [] : ["id: not the hash of the body"];
}

/** One inline button, in Telegram's shape. */
export interface PanelButton {
  text: string;
  callback_data: string;
}

/** A command, in Telegram's shape; `current` is the callback data of the button in force. */
export interface PanelCommand {
  command: string;
  description: string;
  inline_keyboard?: PanelButton[][];
  current?: string;
}

/** What a strategy declares of itself (panel.schema.json), channel-neutral. */
export interface Panel {
  defaults: PanelCommand[];
  commands: PanelCommand[];
}

/** A strategy's answer to a press: a text, a new set of buttons, or both. */
export interface CommandReply {
  text?: string;
  inline_keyboard?: PanelButton[][];
}

/** How a surface formats a value: `percent` is a fraction, `duration` seconds, `time` Unix seconds. */
export type ValueKind = "count" | "amount" | "price" | "percent" | "ratio" | "duration" | "time";

export interface ReportValue {
  value: number;
  kind: ValueKind;
  unit?: string;
}

export interface ReportFigure extends ReportValue {
  name: string;
}

export interface ReportPosition {
  instrument: string;
  side: "long" | "short";
  size: ReportValue;
  expires_at?: string;
  note?: string;
}

/** A markdown detail uses bold, code, links and line breaks; a time is written `{at: <UTC>}`. */
export interface ReportDetail {
  format: "plain" | "markdown";
  text: string;
}

/** What a strategy reports of itself (report.schema.json), in Chinese. */
export interface Report {
  version: 1;
  summary: string;
  state?: string;
  next_at?: string | null;
  positions?: ReportPosition[];
  pnl?: ReportFigure[];
  metrics?: ReportFigure[];
  details?: ReportDetail[];
}

const isReportSchema = validator<Report>("report");

/** Empty when a strategy's report is well formed and within its caps. */
export function reportProblems(r: unknown): string[] {
  return isReportSchema(r) ? [] : [errors(isReportSchema)];
}

/** What a dashboard card draws, one of the catalog the console can draw (card.schema.json). */
export type CardView =
  | { kind: "figures"; metrics: string[] }
  | { kind: "line"; metric: string; days: number }
  | { kind: "sparkline"; metric: string; days: number }
  | { kind: "donut"; metrics: string[] }
  | { kind: "positions" }
  | { kind: "details" };

/** A dashboard card an agent proposes; `source` is the strategy or data source it draws from. */
export interface DashboardCard {
  version: 1;
  type: "dashboard_card";
  id: string;
  title: string;
  source: string;
  view: CardView;
}

const isCardSchema = validator<DashboardCard>("card");

/** Empty when a dashboard card is well formed; the schema says it all. */
export function cardProblems(c: unknown): string[] {
  return isCardSchema(c) ? [] : [errors(isCardSchema)];
}

const isPanelSchema = validator<Panel>("panel");

/** Empty when a strategy's declaration is well formed: the schema, one command per name, and a
 * current value that is one of its command's buttons. */
export function panelProblems(p: unknown): string[] {
  if (!isPanelSchema(p)) return [errors(isPanelSchema)];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const c of [...p.defaults, ...p.commands]) {
    if (seen.has(c.command)) problems.push(`${c.command}: declared twice`);
    seen.add(c.command);
    const data = (c.inline_keyboard ?? []).flat().map((b) => b.callback_data);
    if (c.current !== undefined && !data.includes(c.current)) {
      problems.push(`${c.command}: current is none of its buttons`);
    }
  }
  return problems;
}

export const manifestHash = (m: Manifest): string => bodyHash({ ...m });
export const bundleHash = (b: CodeBundle): string => bodyHash({ ...b });

/** Empty when the manifest is approvable as far as its own text goes. */
export function manifestProblems(m: unknown): string[] {
  return isManifestSchema(m) ? [] : [errors(isManifestSchema)];
}

/** Empty when a data source's manifest is approvable as far as its own text goes. */
export function sourceManifestProblems(m: unknown): string[] {
  return isSourceManifestSchema(m) ? [] : [errors(isSourceManifestSchema)];
}

/** A data source's manifest, told from a strategy's by its type. */
export const isSource = (m: { type: string }): m is SourceManifest => m.type === "source_manifest";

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
  source_manifest: (m: unknown) => isSourceManifestSchema(m),
  code_bundle: (b: unknown) => isBundleSchema(b),
  "registration.v3": (r: unknown) => isRegistrationSchema(r),
  resume: (r: unknown) => isResumeSchema(r),
  command_request: (r: unknown) => isCommandRequestSchema(r),
  source_enable: (r: unknown) => isSourceEnableSchema(r),
  panel: (p: unknown) => isPanelSchema(p),
  report: (r: unknown) => isReportSchema(r),
  card: (c: unknown) => isCardSchema(c),
  library_key: (r: unknown) => isLibraryKeySchema(r),
};
