// What the console does with the databases, for a signed-in human and for an agent it has
// authenticated: the checks the engine's control API made before,
// over the rows of `tables.ts`. Nothing here approves, puts live or enters a key: the
// supervisor and the signing machine verify every passkey over every row themselves, and every
// order waits for a human's passkey at the signing machine.
import canonicalize from "canonicalize";
import {
  bundleHash,
  bundleProblems,
  cardProblems,
  isHosted,
  isSource,
  libraryKeyProblems,
  manifestHash,
  manifestProblems,
  orderRequestProblems,
  commandRequestProblems,
  registrationProblems,
  resumeProblems,
  sourceEnableProblems,
  sourceManifestProblems,
  subaccountUidProblem,
  type CodeBundle,
  type DashboardCard,
  type LibraryKeyRequest,
  type Manifest,
  type RegistrationBody,
  type Report,
  type CommandRequestBody,
  type ResumeBody,
  type SourceEnableBody,
  type SourceManifest,
} from "@sunshine/signer/contracts";
import { DEFAULT_PANEL, NO_PANEL } from "../commands.ts";
import {
  BAD_LAYOUT,
  isArranged,
  readPlaced,
  readSave,
  type StoredLayouts,
} from "../dashboard-layout.ts";
import { HISTORY_DAYS, TREND_DAYS, TREND_POINTS, figuresOf, type History } from "../dashboard.ts";
import { envOf, type Env } from "../env.ts";
import type { Json } from "../json.ts";
import type { LibraryKey } from "../library.ts";
import { positionChange, type ApprovalContext } from "../approval-context.ts";
import type { StrategyName } from "./manifests.ts";
import { BEAT_SECS, heldContracts, reportedPositions, type LiveStrategy } from "../run-board.ts";
import type { Decision } from "../approval-state.ts";
import { stage } from "../requests.ts";
import { live, unstored, type Lifecycle } from "../lifecycle.ts";
import type {
  Assertion,
  CardRow,
  ConsoleTables,
  OrderRequestRow,
  HeldItem,
  PendingItem,
  RecentOrder,
  ReceiptRow,
  RegistrationRow,
  Rejection,
  SourceEnableRow,
  StoredManifest,
  StrategyRow,
  WrittenItem,
} from "./tables.ts";

export type Status = 400 | 403 | 404;

export type { StrategyName } from "./manifests.ts";

/**
 * A request refused, with what the caller may be told: `message` an agent, in English, and
 * `shown` the human on the console, in Chinese. A refusal only a malformed call can meet has
 * no words of its own for the human.
 */
export class Refusal extends Error {
  readonly status: Status;
  readonly shown: string;

  constructor(status: Status, message: string, shown = "请求被拒绝，未执行") {
    super(message);
    this.status = status;
    this.shown = shown;
  }
}

const bad = (m: string, shown?: string) => new Refusal(400, m, shown);
const forbidden = (m: string, shown?: string) => new Refusal(403, m, shown);
const notFound = (m: string) => new Refusal(404, `not found: ${m}`, `找不到 ${m}`);

const ROLE = { trade: "交易密钥", read: "只读密钥" } as const;

/** A source enable nobody took up before the human's signature stopped counting. */
export const NEVER_TAKEN = "签名已过期，进程管理器没有受理";

/** A contract problem a human's enable can meet, as the console says it. */
const takenText = (problem: string) =>
  problem.replace(/^subaccount uid (\S+) belongs to (.+)$/, "子账户 UID $1 已属于策略 $2");

const HASH = /^[0-9a-f]{64}$/;
const STRATEGY_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const ASSERTION_FIELDS = [
  "credentialId",
  "authenticatorData",
  "clientDataJson",
  "signature",
] as const;
const MAX_FIELD = 4096;
const MAX_REASON = 500;
const RECENT = 100;
/** How many of a strategy's latest command presses its run page follows. */
const PRESSES_SHOWN = 4;
// An order request's answer waits this long for its host; then the agent reads it later.
const ANSWER_WAIT_MS = 5000;
const ANSWER_POLL_MS = 200;

export interface Limits {
  maxStrategies: number;
  maxStored: number;
  maxWaiting: number;
  /** Dashboard cards of one agent that no human removed. */
  maxCards: number;
}

export function limitsFromEnv(): Limits {
  const n = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
  return {
    maxStrategies: n("AGENT_MAX_STRATEGIES", 20),
    maxStored: n("AGENT_MAX_STORED", 500),
    maxWaiting: n("AGENT_MAX_IN_FLIGHT_ORDERS", 4),
    maxCards: n("AGENT_MAX_CARDS", 20),
  };
}

function object(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hash(value: unknown): string {
  if (typeof value !== "string" || !HASH.test(value)) throw bad("bad hash", "哈希格式不对");
  return value;
}

export function agentId(value: unknown): string {
  if (typeof value !== "string" || !AGENT_ID.test(value)) throw bad("bad agent identity");
  return value;
}

export function assertion(value: unknown): Assertion {
  if (!object(value)) throw bad("missing assertion", "缺少通行密钥签名");
  const clean = {} as Assertion;
  for (const f of ASSERTION_FIELDS) {
    const v = value[f];
    if (typeof v !== "string" || v === "" || v.length > MAX_FIELD) {
      throw bad(`bad assertion field ${f}`, "通行密钥签名格式不对");
    }
    clean[f] = v;
  }
  return clean;
}

/** The human's optional reason for a rejection: trimmed, and null when there is none. */
export function rejectionReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw bad("bad reason", "拒绝理由格式不对");
  const reason = value.trim();
  if (reason.length > MAX_REASON)
    throw bad(
      `reason: more than ${MAX_REASON} characters`,
      `拒绝理由不能超过 ${MAX_REASON} 个字符`,
    );
  return reason === "" ? null : reason;
}

/**
 * How long the signer and the supervisor hold an approved act: `APPROVAL_HOLD_SECONDS`, 10 by
 * default, as theirs. The console only shows it as a countdown.
 */
export function approvalHoldSecs(): number {
  const n = Number(process.env.APPROVAL_HOLD_SECONDS ?? "10");
  return Number.isFinite(n) && n >= 0 ? n : 10;
}

/**
 * A strategy as the console lists it. A retired version 1 row, and an agent strategy that has
 * only manifests of the retired format, are listed apart (旧版) and never shown as running.
 */
export function strategyJson(
  s: StrategyRow,
  state: Lifecycle,
  asked = false,
  legacy = false,
  name: string = s.id,
  source = false,
): { [key: string]: Json } {
  if (s.kind === "agent" && !legacy) {
    return {
      id: s.id,
      // What a person reads: its newest version's title (`ConsoleService.names`).
      name,
      kind: s.kind,
      agent: s.agent,
      approvedManifest: s.approvedHash,
      itemPublicKey: s.itemPublicKey,
      enabled: s.enabled,
      // The environment its last enable chose; one enabled before the choice ran on demo.
      env: envOf(s.env),
      // The subaccount its last enable's two keys belong to, and the keys.
      subaccountUid: s.subaccountUid,
      keys:
        s.tradeKey === null || s.readKey === null ? null : { trade: s.tradeKey, read: s.readKey },
      // A data source: hosted code that only reads and reports, and never places an order. Its one
      // key, when its manifest asks for one; it never has a trade key.
      ...(source ? { source: true, readKey: s.readKey } : {}),
      // What runs of it, as the supervisor stored it (contracts/strategy_lifecycle.json).
      running: live(state),
      state: { ...state },
      // A version its agent asked for waits for a human's approval (the approval machine's).
      asked,
    };
  }
  return {
    id: s.id,
    kind: s.kind,
    legacy: true,
    subaccount: s.subaccount,
    config: s.config,
    enabled: false,
    running: false,
  };
}

/** A manifest the console stores: a strategy's, or a data source's. */
type AnyManifest = Manifest | SourceManifest;

const sourceBody = (body: unknown): boolean => object(body) && body.type === "source_manifest";

const anyManifestProblems = (m: unknown): string[] =>
  sourceBody(m) ? sourceManifestProblems(m) : manifestProblems(m);

/** Older manifest formats are retired. */
const current = (body: Json): boolean => object(body) && (body.version === 2 || sourceBody(body));

const DECIDED = new Set(["held", "applied", "undone", "refused"]);

/**
 * A registration as a fact of a strategy's state: an enable names the hash of the manifest it
 * carries, a disable the hash it takes off, each with what the signer decided about it. One the
 * console cannot read is no fact.
 */
const decisionFact = (d: RegistrationRow["decision"]): Decision | null =>
  d !== null && DECIDED.has(d.status) ? (d as Decision) : null;

interface RegistrationFact {
  action: "enable" | "disable";
  manifest: string;
  submittedAt: string;
  decision: Decision | null;
}

function registrationFact(r: RegistrationRow | null): RegistrationFact | null {
  const body = r?.body;
  if (r == null || !object(body)) return null;
  const decision = decisionFact(r.decision);
  if (body.action === "enable" && object(body.manifest)) {
    return {
      action: "enable",
      manifest: manifestHash(body.manifest as unknown as Manifest),
      submittedAt: r.submittedAt,
      decision,
    };
  }
  if (body.action === "disable" && typeof body.manifest_hash === "string") {
    return {
      action: "disable",
      manifest: body.manifest_hash,
      submittedAt: r.submittedAt,
      decision,
    };
  }
  return null;
}

/** A registration as a review page tells it: what it did, where and with which keys. */
export interface RegistrationView {
  action: "enable" | "disable";
  manifest: string;
  submittedAt: string;
  decision: Decision | null;
  env: Env | null;
  keys: { trade: string; read: string } | null;
  /** A data source's enable: the read-only key it names, and its id, which an undo names. */
  readKey?: string | null;
  request?: string;
}

/**
 * What became of a data source's enable or disable, in the words the signer uses of a
 * registration, so every page tells both the same way. The supervisor holds it: until it says
 * what became of it, the hold is this console's estimate, as for a command press.
 */
function sourceDecision(r: SourceEnableRow, holdSecs: number, now: number): Decision | null {
  const said = r.outcomes.supervisor;
  if (said !== undefined) {
    if (said.outcome === "applied") return { status: "applied" };
    if (said.outcome === "undone") return { status: "undone" };
    return {
      status: "refused",
      detail: said.outcome === "expired" ? NEVER_TAKEN : (said.reason ?? ""),
    };
  }
  if (r.undone) return { status: "undone" };
  const at = stage(r, holdSecs, now);
  if (at.kind === "held") {
    return {
      status: "held",
      hold_ends: new Date(Date.parse(r.at) + holdSecs * 1000).toISOString(),
    };
  }
  return at.kind === "settled" ? { status: "refused", detail: NEVER_TAKEN } : null;
}

function sourceEnableView(
  r: SourceEnableRow | undefined,
  holdSecs: number,
  now: number,
): RegistrationView | null {
  if (r === undefined) return null;
  const { action, manifest_hash: manifest, read_key: readKey } = r.body;
  if ((action !== "enable" && action !== "disable") || typeof manifest !== "string") return null;
  return {
    action,
    manifest,
    submittedAt: r.at,
    decision: sourceDecision(r, holdSecs, now),
    env: action === "enable" ? envOf(r.body.env) : null,
    keys: null,
    readKey: typeof readKey === "string" ? readKey : null,
    request: r.id,
  };
}

function registrationView(r: RegistrationRow | null): RegistrationView | null {
  const fact = registrationFact(r);
  const body = r?.body;
  if (fact === null || !object(body)) return null;
  const keys = object(body.keys) ? body.keys : null;
  return {
    ...fact,
    env: fact.action === "enable" ? envOf(body.env) : null,
    keys:
      keys !== null && typeof keys.trade === "string" && typeof keys.read === "string"
        ? { trade: keys.trade, read: keys.read }
        : null,
  };
}

export interface OrderEvent {
  status: string;
  at: string;
  orderId?: string;
  detail?: string;
}

/** A human's rejection as the console and the agent read it. */
export interface Rejected {
  at: string;
  reason: string | null;
}

const rejected = (r: Rejection | undefined): Rejected | null =>
  r === undefined ? null : { at: r.at, reason: r.reason };

export type OrderStory = PendingItem & {
  rejected: Rejected | null;
  receipts: ReceiptRow[];
  undone: boolean;
  approved: boolean;
  holdSecs: number;
  now: string;
  strategy: {
    id: string;
    name: string;
    /** The number of the version it runs; null when none is approved. */
    version: number | null;
    env: Env | null;
    subaccountUid: string | null;
  } | null;
};

/** An item for its review page: waiting for approval, or rejected by the human. */
export type ReviewedItem = PendingItem & { rejected: Rejected | null };

export interface OrderView {
  request_id: string;
  status: string;
  order_id: string | null;
  action: Json;
  events: OrderEvent[];
}

/** What an agent reads when the human rejected its order on the approvals page. */
export const REJECTED_BY_HUMAN = "rejected_by_human";

function itemView(
  written: WrittenItem,
  receipts: ReceiptRow[],
  rejection: Rejection | undefined,
): OrderView {
  const action = written.body.action as { kind: string; parent?: string };
  const cancel = action.kind === "cancel";
  const first: OrderEvent = {
    status: cancel ? "canceled" : "submitted",
    at: written.submittedAt,
    orderId: cancel ? (action.parent ?? written.id) : written.id,
  };
  const later: OrderEvent[] = [];
  const own = receipts.filter((r) => r.item === written.id);
  for (const r of own) {
    const event: OrderEvent = {
      status: r.status,
      at: r.ts,
      orderId: written.id,
    };
    const detail = r.detail ?? (r.fill === null ? null : `${r.fill.size} at ${r.fill.avg_price}`);
    if (detail) event.detail = detail;
    later.push(event);
  }
  if (rejection !== undefined) {
    const event: OrderEvent = { status: REJECTED_BY_HUMAN, at: rejection.at, orderId: written.id };
    if (rejection.reason !== null) event.detail = rejection.reason;
    later.push(event);
  }
  // Receipts carry the signer's clock and a rejection the database's: ordered by instant.
  const events = [first, ...later.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))];
  // The signer never learns of a rejection: it lets the item expire, or declines it for a
  // reason of its own. Unless it accepted an approval anyway, the human's word is the outcome.
  const status =
    rejection !== undefined && !own.some((r) => r.status === "accepted")
      ? REJECTED_BY_HUMAN
      : events[events.length - 1].status;
  return {
    request_id: written.requestId ?? "",
    status,
    order_id: written.id,
    action: action as Json,
    events,
  };
}

/** A request no item answers for: waiting for its host, refused by it, or expired. */
function requestView(r: OrderRequestRow): OrderView {
  const action = (r.body as { action?: Json } | null)?.action ?? null;
  const events: OrderEvent[] = [{ status: "requested", at: r.requestedAt }];
  const outcome = r.outcome ?? (r.late ? "expired" : null);
  if (outcome !== null) {
    const event: OrderEvent = { status: outcome, at: r.decidedAt ?? r.requestedAt };
    const detail = r.detail ?? (r.outcome === null ? "not taken up in time; never placed" : null);
    if (detail) event.detail = detail;
    events.push(event);
  }
  return {
    request_id: r.requestId,
    status: events[events.length - 1].status,
    order_id: null,
    action,
    events,
  };
}

export class ConsoleService {
  private readonly t: ConsoleTables;
  private readonly limits: Limits;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    tables: ConsoleTables,
    limits: Limits = limitsFromEnv(),
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
  ) {
    this.t = tables;
    this.limits = limits;
    this.sleep = sleep;
  }

  // What any reader of a strategy needs ----------------------------------------------------

  /** Each strategy's manifest hashes in the order they were submitted: v1 first. */
  private async versions(): Promise<Map<string, string[]>> {
    const order = new Map<string, string[]>();
    for (const r of await this.t.versionOrder()) {
      const list = order.get(r.strategy) ?? [];
      list.push(r.hash);
      order.set(r.strategy, list);
    }
    return order;
  }

  /**
   * What a person calls each agent strategy: the title of its newest version, when that
   * version is stored as its hash says; else its id. With the number of that version, and
   * whether it is a data source: an id keeps the kind of its first manifest.
   */
  async names(): Promise<Record<string, StrategyName>> {
    const [newest, order] = await Promise.all([this.t.newestManifests(), this.versions()]);
    const names: Record<string, StrategyName> = {};
    for (const m of newest) {
      const body = m.body as unknown as Manifest;
      const sound =
        anyManifestProblems(body).length === 0 &&
        body.id === m.strategy &&
        manifestHash(body) === m.hash;
      names[m.strategy] = {
        name: sound ? body.title : m.strategy,
        newest: order.get(m.strategy)?.length ?? 1,
        ...(sourceBody(m.body) ? { source: true } : {}),
      };
    }
    return names;
  }

  private async rejectedManifests(hashes: string[]): Promise<Map<string, Rejection>> {
    return new Map((await this.t.rejections("manifest", hashes)).map((r) => [r.target, r]));
  }

  private async rejectedManifest(h: string): Promise<boolean> {
    return (await this.t.rejections("manifest", [h])).length > 0;
  }

  private async strategy(id: string): Promise<StrategyRow | null> {
    return (await this.t.strategies()).find((s) => s.id === id) ?? null;
  }

  private async approvedManifest(s: StrategyRow): Promise<AnyManifest | null> {
    if (s.kind !== "agent" || s.approvedHash === null) return null;
    const stored = await this.t.manifest(s.approvedHash);
    return stored === null ? null : (stored.body as unknown as AnyManifest);
  }

  /** Another agent's strategy reads as missing: an agent learns nothing of it. */
  private async owned(id: unknown, agent: string): Promise<StrategyRow> {
    const s = typeof id === "string" ? await this.strategy(id) : null;
    if (s === null || s.kind !== "agent" || s.agent !== agent) throw notFound(String(id));
    return s;
  }

  private async detail(s: StrategyRow, now: Date = new Date()) {
    const stored = await this.t.manifestsOf(s.id);
    const refused = await this.rejectedManifests(stored.map((m) => m.hash));
    const versions = stored.map((m) => ({
      hash: m.hash,
      hosted: object(m.body) && "code" in m.body,
      submittedBy: m.submittedBy,
      submittedAt: m.submittedAt,
      approved: m.hash === s.approvedHash,
      rejected: rejected(refused.get(m.hash)),
    }));
    const { state, asked, legacy, source } = await this.standing(s);
    const kept = (await this.t.reports()).find((r) => r.strategy === s.id);
    const name = (await this.names())[s.id]?.name;
    return {
      ...strategyJson(s, state, asked, legacy, name, source),
      state,
      running: live(state),
      asked,
      versions,
      // The latest passkey-signed decision about it, for the review page's story.
      registration: await this.decided(s.id, source, now),
      // What it last reported holding: a strategy is taken off only once it holds none. A
      // data source places no order, so positions in its report are readings, never its own.
      holds: !source && heldContracts(kept?.report ?? null) > 0,
    };
  }

  /**
   * The latest passkey-signed decision about a strategy, with what the signer said of it; or
   * about a data source, with what the supervisor said.
   */
  private async decided(
    id: string,
    source: boolean,
    now: Date = new Date(),
  ): Promise<RegistrationView | null> {
    if (!source) return registrationView(await this.t.latestRegistration(id));
    const [latest] = await this.t.sourceEnables(id);
    return sourceEnableView(latest, approvalHoldSecs(), now.getTime());
  }

  private async listed(rows: StrategyRow[]) {
    const names = await this.names();
    return Promise.all(
      rows.map(async (s) => {
        const { state, asked, legacy, source } = await this.standing(s);
        return strategyJson(s, state, asked, legacy, names[s.id]?.name, source);
      }),
    );
  }

  /**
   * What runs of a strategy, as the supervisor stored it, and whether a version its agent asked
   * for waits for approval. A retired row, or an agent strategy with only manifests of the
   * retired format, is legacy and never runs.
   */
  private async standing(
    s: StrategyRow,
  ): Promise<{ state: Lifecycle; asked: boolean; legacy: boolean; source: boolean }> {
    const off: Lifecycle = { state: "off" };
    if (s.kind !== "agent") return { state: off, asked: false, legacy: true, source: false };
    const stored = await this.t.manifestsOf(s.id);
    const readable = new Set(stored.filter((m) => current(m.body)).map((m) => m.hash));
    if (stored.length > 0 && readable.size === 0)
      return { state: off, asked: false, legacy: true, source: false };
    const refused = await this.rejectedManifests([...readable]);
    // A version the human rejected is asked for no longer; the latest request is open while it
    // names a version other than the approved one.
    let latest: { manifest: string; requestedAt: string } | null = null;
    for (const r of await this.t.enableRequests()) {
      if (r.strategy !== s.id || !readable.has(r.manifest) || refused.has(r.manifest)) continue;
      if (latest === null || Date.parse(r.requestedAt) > Date.parse(latest.requestedAt)) latest = r;
    }
    return {
      state: (await this.t.lifecycle(s.id)) ?? unstored(s.approvedHash),
      asked: latest !== null && latest.manifest !== s.approvedHash,
      legacy: false,
      source: stored.some((m) => sourceBody(m.body)),
    };
  }

  // The human's console --------------------------------------------------------------------

  async listStrategies() {
    return this.listed(await this.t.strategies());
  }

  async humanStrategy(id: string, now: Date = new Date()) {
    const s = STRATEGY_ID.test(id) ? await this.strategy(id) : null;
    return s === null ? null : this.detail(s, now);
  }

  async humanManifest(h: string): Promise<StoredManifest | null> {
    return HASH.test(h) ? this.t.manifest(h) : null;
  }

  async humanContent(kind: "code_bundle", h: string): Promise<Json | null> {
    return HASH.test(h) ? this.t.content(kind, h) : null;
  }

  /**
   * The requests agents made, newest first: one waits for the human while it names its
   * strategy's newest submitted version (`latest`), is not live and was not rejected. Each
   * carries its version's number (v1 the first submitted) and the newest's.
   */
  async enableRequests(now: Date = new Date()) {
    const approved = new Map(
      (await this.t.strategies()).filter((s) => s.enabled).map((s) => [s.id, s.approvedHash]),
    );
    const [requests, order] = await Promise.all([this.t.enableRequests(), this.versions()]);
    const manifests = [...new Set(requests.map((r) => r.manifest))];
    const [refused, signed, sources] = await Promise.all([
      this.rejectedManifests(manifests),
      this.t.enableDecisions(manifests),
      this.t.sourceEnables(),
    ]);
    // A data source's version is signed for by a source enable, which the supervisor decides.
    for (const r of sources.toReversed()) {
      const view = sourceEnableView(r, approvalHoldSecs(), now.getTime());
      if (view?.action === "enable" && manifests.includes(view.manifest))
        signed.set(view.manifest, view.decision);
    }
    return requests.map((r) => {
      const versions = order.get(r.strategy) ?? [];
      const at = versions.indexOf(r.manifest);
      return {
        ...r,
        live: approved.get(r.strategy) === r.manifest,
        // A version the human rejected is asked no longer; the approvals list shows it so.
        rejected: refused.has(r.manifest),
        // The human signed an enable for it: what the signer said of it, null while silent.
        approval: signed.has(r.manifest) ? { decision: signed.get(r.manifest) ?? null } : null,
        // A newer version closes the older ones: only the newest submitted is still open.
        latest: at !== -1 && at === versions.length - 1,
        version: at === -1 ? null : at + 1,
        newest:
          versions.length === 0 ? null : { manifest: versions.at(-1)!, version: versions.length },
      };
    });
  }

  /** Items waiting for approval, without those the human rejected. */
  async pending(): Promise<PendingItem[]> {
    const waiting = await this.t.pending();
    const refused = await this.t.rejections(
      "item",
      waiting.map((p) => p.id),
    );
    const gone = new Set(refused.map((r) => r.target));
    return waiting.filter((p) => !gone.has(p.id));
  }

  /**
   * Orders the human approved that the signer still holds, with the hold as this console
   * estimates it and the server's clock, for the approvals page to count down and undo.
   */
  async held(
    now: Date = new Date(),
  ): Promise<{ holdSecs: number; now: string; items: HeldItem[] }> {
    return {
      holdSecs: approvalHoldSecs(),
      now: now.toISOString(),
      items: await this.t.heldItems(),
    };
  }

  /**
   * An undo of an order's approval in its hold, by the human named: recorded in
   * request_undos under the item's id, with no signature, and the signer voids the order if it
   * still holds it. Only an order the signer still holds can be undone here.
   */
  async undoApproval(item: unknown, by: string): Promise<void> {
    if (typeof item !== "string" || !HASH.test(item)) throw bad("bad item id", "订单 ID 格式不对");
    if (by.trim() === "") throw bad("an undo names who undid it", "撤销须写明是谁撤销的");
    if (!(await this.t.heldItems()).some((h) => h.id === item)) {
      throw bad("this order is no longer in its hold", "这张单已不在等待期内");
    }
    await this.t.insertUndo(item, by);
  }

  /**
   * One order for its page, whatever became of it: the item, the human's rejection, the
   * signer's receipts in order, whether the human undid its approval, the hold as this console
   * estimates it, and the strategy it belongs to as a person names it.
   */
  async order(item: string, now: Date = new Date()): Promise<OrderStory | null> {
    if (!HASH.test(item)) throw bad("bad item id", "订单 ID 格式不对");
    const found = await this.t.item(item);
    if (found === null) return null;
    const [[refused], receipts, held, approved] = await Promise.all([
      this.t.rejections("item", [item]),
      this.t.receiptsOf([item]),
      this.t.heldItems(),
      this.t.approved(item),
    ]);
    const id = typeof found.body.strategy === "string" ? found.body.strategy : null;
    const s = id === null ? null : await this.strategy(id);
    let strategy: OrderStory["strategy"] = null;
    if (s !== null) {
      const known = (await this.names())[s.id];
      const order = (await this.versions()).get(s.id) ?? [];
      const at = s.approvedHash === null ? -1 : order.indexOf(s.approvedHash);
      strategy = {
        id: s.id,
        name: known?.name ?? s.id,
        version: at === -1 ? null : at + 1,
        env: s.env,
        subaccountUid: s.subaccountUid,
      };
    }
    return {
      ...found,
      rejected: rejected(refused),
      receipts: receipts.filter((r) => r.item === item),
      undone: held.find((h) => h.id === item)?.undone ?? false,
      approved,
      holdSecs: approvalHoldSecs(),
      now: now.toISOString(),
      strategy,
    };
  }

  /** An item waiting for approval, or one the human rejected; null for anything else. */
  async getPending(item: string): Promise<ReviewedItem | null> {
    if (!HASH.test(item)) throw bad("bad item id", "订单 ID 格式不对");
    const [refused] = await this.t.rejections("item", [item]);
    if (refused !== undefined) {
      const found = await this.t.item(item);
      return found === null ? null : { ...found, rejected: rejected(refused) };
    }
    const found = (await this.t.pending()).find((p) => p.id === item);
    return found === undefined ? null : { ...found, rejected: null };
  }

  /**
   * What the approval page shows beside a pending order: the position it moves, as the
   * strategy's host last reported it.
   */
  async pendingContext(item: string): Promise<ApprovalContext> {
    const found = await this.getPending(item);
    if (found === null) throw notFound(item);
    const body = found.body as {
      strategy?: unknown;
      action?: { order?: { instrument: string; side: string; size: string } };
    };
    const id = typeof body.strategy === "string" ? body.strategy : null;
    const order = body.action?.order;
    const kept = id === null ? undefined : (await this.t.reports()).find((r) => r.strategy === id);
    const position =
      order === undefined ? null : positionChange(reportedPositions(kept?.report ?? null), order);
    return { position };
  }

  async approve(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const item = payload.item;
    if (typeof item !== "string" || !HASH.test(item)) throw bad("bad item id", "订单 ID 格式不对");
    const clean = assertion(payload.assertion);
    if (await this.t.approved(item)) throw bad("already approved", "已批准过");
    const found = await this.getPending(item);
    if (found === null) throw notFound(item);
    if (found.rejected !== null) throw forbidden("a human rejected this item", "这张单已被拒绝");
    await this.t.insertApproval(item, clean);
  }

  /**
   * The signed-in human refuses an item waiting for approval. Only tightening: the console
   * offers it no approval after this, and nothing is written where the signer reads. Refused
   * once anything was decided about it.
   */
  async rejectItem(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const item = payload.item;
    if (typeof item !== "string" || !HASH.test(item)) throw bad("bad item id", "订单 ID 格式不对");
    const reason = rejectionReason(payload.reason);
    if (await this.t.approved(item)) throw bad("already approved", "已批准过");
    const found = await this.getPending(item);
    if (found === null) throw notFound(item);
    if (found.rejected !== null) throw bad("already rejected", "已拒绝过");
    if (!(await this.t.insertRejection("item", item, reason, user))) {
      throw bad("already rejected", "已拒绝过");
    }
  }

  /**
   * The signed-in human refuses a version an agent asked to have enabled: it leaves the list,
   * and neither the human's console nor the agent can ask for it again. Refused once a passkey
   * approval of it is with the signer, or when nothing asks for it.
   */
  async rejectManifest(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const h = payload.manifest;
    if (typeof h !== "string" || !HASH.test(h))
      throw bad("bad manifest hash", "策略描述哈希格式不对");
    const reason = rejectionReason(payload.reason);
    const stored = await this.t.manifest(h);
    const s = stored === null ? null : await this.strategy(stored.strategy);
    if (stored === null || s === null || s.kind !== "agent") throw notFound(h);
    if (await this.rejectedManifest(h)) throw bad("already rejected", "已拒绝过");
    const waiting = (await this.enableRequests()).some(
      (r) => r.strategy === s.id && r.manifest === h && !r.live && r.latest && !r.rejected,
    );
    if (!waiting) throw bad("no request waits for this version", "这个版本没有待审核的请求");
    const signed = await this.decided(s.id, sourceBody(stored.body));
    // A passkey approval its holder has not refused or undone goes ahead whatever the console
    // says: the version is decided.
    const ahead = signed?.decision == null || ["held", "applied"].includes(signed.decision.status);
    if (signed?.action === "enable" && signed.manifest === h && ahead) {
      throw bad("already approved", "已批准过");
    }
    if (!(await this.t.insertRejection("manifest", h, reason, user))) {
      throw bad("already rejected", "已拒绝过");
    }
  }

  /**
   * A human's decision to put a strategy live or take it off; both machines check it again. An
   * enable names where it trades and its two library keys, both of one subaccount, which no
   * other enabled strategy trades on.
   */
  async register(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const registration = payload.registration;
    const clean = assertion(payload.assertion);
    const body = object(registration) ? registration.body : undefined;
    if (!object(body) || body.version !== 3) {
      throw bad(
        "this version is retired: an enable names the strategy's env and two keys",
        "这个版本的请求格式已停用：启用须写明环境和两把密钥",
      );
    }
    const problems = registrationProblems(registration);
    if (problems.length > 0)
      throw bad(`not a registration: ${problems[0]}`, `启用或停用请求格式不对：${problems[0]}`);
    const r = registration as { id: string; body: RegistrationBody };
    const all = await this.t.strategies();
    const s = all.find((x) => x.id === r.body.strategy) ?? null;
    if (s === null || s.kind !== "agent") throw notFound(r.body.strategy);
    const sources = await this.sources();
    if (sources.has(s.id)) {
      throw bad(
        `${s.id} is a data source: it is enabled and taken off with a source enable`,
        `${s.id} 是数据源，不能按策略启用或下线`,
      );
    }
    if (r.body.action === "enable") {
      if (r.body.item_public_key !== s.itemPublicKey) {
        throw bad("item key does not match the strategy's", "订单签名公钥与策略的不一致");
      }
      const h = manifestHash(r.body.manifest);
      if (await this.rejectedManifest(h))
        throw forbidden("a human rejected this version", "这个版本已被拒绝");
      const versions = (await this.versions()).get(s.id) ?? [];
      if (versions.includes(h) && versions.at(-1) !== h) {
        throw forbidden(
          `v${versions.indexOf(h) + 1} was overtaken by v${versions.length}: only the newest version may be enabled`,
          `v${versions.indexOf(h) + 1} 已被 v${versions.length} 取代：只能启用最新版本`,
        );
      }
      const stored = await this.t.manifest(h);
      if (
        stored === null ||
        stored.strategy !== s.id ||
        canonicalize(stored.body) !== canonicalize(r.body.manifest)
      ) {
        throw bad("manifest is not the one stored", "策略描述与存档的不一致");
      }
      // One subaccount, one enabled strategy binds only code that trades: a data source may
      // read the subaccount a strategy trades.
      const held = Object.fromEntries(
        all
          .filter((x) => x.enabled && x.subaccountUid !== null && !sources.has(x.id))
          .map((x) => [x.id, x.subaccountUid as string]),
      );
      const taken = subaccountUidProblem(r.body, held);
      if (taken !== null) throw bad(taken, takenText(taken));
      const keys = await this.t.libraryKeys();
      const enable = r.body;
      for (const [role, holder] of [
        ["trade", "signer"],
        ["read", "supervisor"],
      ] as const) {
        const k = keys.find((x) => x.holder === holder && x.keyId === enable.keys[role]);
        if (k === undefined || k.state !== "stored")
          throw bad(`${role} key: not in the library`, `${ROLE[role]}不在密钥库里`);
        if (k.uid !== r.body.subaccount_uid) {
          throw bad(
            `${role} key: not of subaccount uid ${r.body.subaccount_uid}`,
            `${ROLE[role]}不属于子账户 UID ${r.body.subaccount_uid}`,
          );
        }
        if (k.bound !== null && k.bound.strategy !== s.id) {
          throw bad(
            `${role} key: serves ${k.bound.strategy}`,
            `${ROLE[role]}正在给 ${k.bound.strategy} 用`,
          );
        }
      }
    } else if (r.body.manifest_hash !== s.approvedHash) {
      throw bad("names a manifest that is not the live one", "写的策略描述不是正在运行的那一版");
    }
    await this.t.insertRegistration(r.id, s.id, r.body as unknown as Json, clean);
  }

  /** The ids that are data sources: those whose newest manifest is a source's. */
  private async sources(): Promise<Set<string>> {
    return new Set(
      (await this.t.newestManifests()).filter((m) => sourceBody(m.body)).map((m) => m.strategy),
    );
  }

  /**
   * A human's decision to run a data source or take it off, which the supervisor checks again,
   * verifies and holds; the signing machine takes no part, since a source places no order. An
   * enable names where it reads and, exactly when its manifest asks for one, a read-only key of
   * the library with that key's subaccount. A source may read a subaccount a strategy trades;
   * a read-only key still serves one hosted code.
   */
  async sourceEnable(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const clean = assertion(payload.assertion);
    const problems = sourceEnableProblems(payload.request);
    if (problems.length > 0)
      throw bad(
        `not a source enable: ${problems[0]}`,
        `数据源的启用或下线请求格式不对：${problems[0]}`,
      );
    const r = payload.request as { id: string; body: SourceEnableBody };
    const s = await this.strategy(r.body.strategy);
    if (s === null || s.kind !== "agent") throw notFound(r.body.strategy);
    if (r.body.action === "disable") {
      if (!(await this.sources()).has(s.id))
        throw bad(`${s.id} is not a data source`, `${s.id} 不是数据源`);
      if (r.body.manifest_hash !== s.approvedHash)
        throw bad("names a manifest that is not the live one", "写的描述不是正在运行的那一版");
    } else {
      const h = r.body.manifest_hash;
      const stored = await this.t.manifest(h);
      if (stored === null || stored.strategy !== s.id)
        throw bad("manifest is not the one stored", "描述与存档的不一致");
      if (!sourceBody(stored.body) || sourceManifestProblems(stored.body).length > 0)
        throw bad(`${s.id} is not a data source`, `${s.id} 不是数据源`);
      if (await this.rejectedManifest(h))
        throw forbidden("a human rejected this version", "这个版本已被拒绝");
      const versions = (await this.versions()).get(s.id) ?? [];
      if (versions.at(-1) !== h) {
        throw forbidden(
          `v${versions.indexOf(h) + 1} was overtaken by v${versions.length}: only the newest version may be enabled`,
          `v${versions.indexOf(h) + 1} 已被 v${versions.length} 取代：只能启用最新版本`,
        );
      }
      const asks = (stored.body as unknown as SourceManifest).read_key === true;
      const keyId = r.body.read_key;
      if (!asks && keyId !== undefined)
        throw bad("read_key: this source holds no key", "这个数据源不持有密钥，不能给它密钥");
      if (asks) {
        if (keyId === undefined)
          throw bad("read_key: this source needs a read-only key", "这个数据源须选一把只读密钥");
        const k = (await this.t.libraryKeys()).find(
          (x) => x.holder === "supervisor" && x.keyId === keyId,
        );
        if (k === undefined || k.state !== "stored")
          throw bad("read key: not in the library", `${ROLE.read}不在密钥库里`);
        if (k.uid !== r.body.subaccount_uid) {
          throw bad(
            `read key: not of subaccount uid ${r.body.subaccount_uid}`,
            `${ROLE.read}不属于子账户 UID ${r.body.subaccount_uid}`,
          );
        }
        if (k.env !== null && k.env !== r.body.env)
          throw bad(`read key: not a ${r.body.env} key`, `${ROLE.read}不属于所选的环境`);
        if (k.bound !== null && k.bound.strategy !== s.id) {
          throw bad(
            `read key: serves ${k.bound.strategy}`,
            `${ROLE.read}正在给 ${k.bound.strategy} 用`,
          );
        }
      }
    }
    await this.t.insertSourceEnable(r.id, s.id, r.body as unknown as Json, clean);
  }

  approvalPasskeys() {
    return this.t.approvalPasskeys();
  }

  /** What a human may resume: the signer's tighten-only, the one state that tightens itself. */
  async resumable() {
    return { signer: await this.t.signerStatus() };
  }

  /**
   * A human's passkey-signed resume of the signer. Written only while the state it names is still
   * the one shown; the signer verifies the passkey and checks the state again.
   */
  async resume(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const clean = assertion(payload.assertion);
    const problems = resumeProblems(payload.resume);
    if (problems.length > 0)
      throw bad(`not a resume: ${problems[0]}`, `恢复请求格式不对：${problems[0]}`);
    const r = payload.resume as { id: string; body: ResumeBody };
    const now = await this.t.signerStatus();
    if (now?.state !== "tighten_only")
      throw bad("the signer is not in tighten-only", "签名机不在只减仓状态");
    if (now.reason !== r.body.seen)
      throw bad("the state has changed since", "签名机的状态已变，请刷新后再试");
    await this.t.insertResume(r.id, r.body.target, r.body as unknown as Json, clean);
  }

  // A strategy's commands -------------------------------------------------------------------

  /**
   * What a run page's 操作 menu needs: what the strategy declared of its commands and status
   * lines, its latest presses with what became of each and its answer, and the hold as this
   * console estimates it (`APPROVAL_HOLD_SECONDS`, as the engine's): the page counts it down,
   * then waits for the supervisor to say. The supervisor starts its own hold when it reads one.
   */
  async commands(strategy: string, now: Date = new Date()) {
    const holdSecs = approvalHoldSecs();
    const [panel, requests, sources] = await Promise.all([
      this.t.panel(strategy),
      this.t.latestRequests(strategy, PRESSES_SHOWN),
      this.sources(),
    ]);
    // Pause, resume and close act on orders: a data source has only what it declared itself.
    return { panel, holdSecs, requests, now: now.toISOString(), source: sources.has(strategy) };
  }

  /**
   * A human's passkey-signed press of one of a live strategy's commands. The console checks only
   * that the strategy is live and declares the command, so the human hears a mistake now; what a
   * press means is the strategy's to decide, and the platform judges no command's risk. The
   * supervisor verifies the passkey and holds the press before the strategy gets it.
   */
  async commandRequest(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const clean = assertion(payload.assertion);
    const problems = commandRequestProblems(payload.request);
    if (problems.length > 0)
      throw bad(`not a command request: ${problems[0]}`, `命令请求格式不对：${problems[0]}`);
    const r = payload.request as { id: string; body: CommandRequestBody };
    await this.liveStrategy(r.body.strategy);
    const stored = await this.t.panel(r.body.strategy);
    // The defaults are pressable whatever the strategy declared: its warden answers them. A data
    // source's warden has no order part, so it has only the commands it declared.
    const source = (await this.sources()).has(r.body.strategy);
    const panel = stored ?? (source ? NO_PANEL : DEFAULT_PANEL);
    const declared = [
      ...(source ? [] : DEFAULT_PANEL.defaults),
      ...panel.defaults,
      ...panel.commands,
    ].some((c) => c.command === r.body.command);
    if (!declared)
      throw bad(
        `${r.body.strategy} has no command ${r.body.command}`,
        `${r.body.strategy} 没有命令 ${r.body.command}`,
      );
    await this.t.insertCommandRequest(r.id, r.body.strategy, r.body as unknown as Json, clean);
  }

  /**
   * An undo of a request in its hold, by the human named: no signature, since an undo only keeps
   * things as they were. Recorded once; one that arrives after a hold ended changes nothing.
   */
  async undoRequest(request: unknown, by: string): Promise<void> {
    if (typeof request !== "string" || !/^[0-9a-f]{64}$/.test(request)) {
      throw bad("not a request id", "请求 ID 格式不对");
    }
    if (by.trim() === "") throw bad("an undo names who undid it", "撤销须写明是谁撤销的");
    await this.t.insertUndo(request, by);
  }

  private async liveStrategy(id: string): Promise<void> {
    const s = await this.strategy(id);
    if (s === null || s.kind !== "agent" || !s.enabled)
      throw bad(`${id} is not a live strategy`, `${id} 不是已上线的策略`);
  }

  // The key library --------------------------------------------------------------------------

  async library(): Promise<{ keys: LibraryKey[]; subaccounts: Record<string, string> }> {
    const [keys, subaccounts] = await Promise.all([this.t.libraryKeys(), this.t.subaccountNames()]);
    return { keys, subaccounts };
  }

  subaccountNames(): Promise<Record<string, string>> {
    return this.t.subaccountNames();
  }

  /**
   * A key renamed from its row: this console's label only, so no passkey and no holder. An
   * empty name takes the name away; the key then shows its note at OKX, else its fingerprint.
   */
  async renameLibraryKey(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const { keyId, holder } = payload;
    if (typeof keyId !== "string" || !/^[0-9a-f]{64}$/.test(keyId))
      throw bad("not a key id", "密钥 ID 格式不对");
    if (holder !== "signer" && holder !== "supervisor") throw bad("not a holder", "密钥持有方不对");
    await this.t.renameLibraryKey(keyId, holder, labelOf(payload.name), user);
  }

  /** A sub-account named on the key library page: this console's label only. */
  async nameSubaccount(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const { uid } = payload;
    if (typeof uid !== "string" || !/^[0-9]{1,32}$/.test(uid))
      throw bad("not a sub-account uid", "子账户 UID 格式不对");
    await this.t.nameSubaccount(uid, labelOf(payload.name), user);
  }

  /**
   * A human's passkey-signed add of one key to the library: one `key_requests` row, role
   * `library`, for the holder the body names, carrying only the envelope sealed to it in the
   * browser. The holder verifies the passkey, opens the envelope and asks the venue itself; the
   * name is this console's label for the key and goes nowhere else.
   */
  async addLibraryKey(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const clean = assertion(payload.assertion);
    const name = labelOf(payload.name ?? "");
    const problems = libraryKeyProblems(payload.request);
    if (problems.length > 0)
      throw bad(`not a library key request: ${problems[0]}`, `密钥库请求格式不对：${problems[0]}`);
    const r = payload.request as LibraryKeyRequest;
    if (r.body.action !== "add" || !("envelope" in r))
      throw bad("only an add is taken here", "这里只接受添加密钥");
    await this.t.insertKeyRequest(
      r.id,
      "library",
      r.body.recipient,
      r.body as unknown as Json,
      r.envelope as unknown as Json,
      clean,
    );
    await this.t.nameLibraryKey(r.body.key_id, name, r.body.recipient, r.id, user);
  }

  // The run board ---------------------------------------------------------------------------

  private async liveRow(s: StrategyRow): Promise<LiveStrategy> {
    const { state } = await this.standing(s);
    return {
      id: s.id,
      env: envOf(s.env),
      lifecycle: state,
      beatSecs: BEAT_SECS,
      version: s.approvedHash,
    };
  }

  /**
   * What the run board is made of, read at one instant: the strategies put live, and each one's
   * latest report and heartbeat.
   */
  async runBoard(now: Date = new Date()) {
    // Strategies put live, and any the supervisor still runs: a version waiting for review is
    // listed under what needs the human, not as a row.
    const agents = (await this.t.strategies()).filter((s) => s.kind === "agent");
    const [strategies, reports, names] = await Promise.all([
      Promise.all(agents.map((s) => this.liveRow(s))).then((all) =>
        all.filter((l, i) => agents[i].enabled || live(l.lifecycle)),
      ),
      this.t.reports(),
      this.names(),
    ]);
    return {
      strategies: strategies.map((l) => ({
        ...l,
        name: names[l.id]?.name ?? l.id,
        source: names[l.id]?.source === true,
      })),
      reports,
      now: now.toISOString(),
    };
  }

  // The dashboard ---------------------------------------------------------------------------

  /** The figures the reports kept of one strategy or source carried over the last `days`. */
  private async history(strategy: string, days: number, now: Date): Promise<History> {
    const since = new Date(now.getTime() - days * 86_400_000);
    const kept = await this.t.reportHistory(strategy, since, TREND_POINTS);
    return {
      strategy,
      days,
      samples: kept.map((k) => ({
        at: k.madeAt,
        figures: figuresOf(object(k.report) ? (k.report as unknown as Report) : null),
      })),
    };
  }

  /**
   * What the dashboard is made of, read at one instant: every enabled strategy and data source
   * with its latest report, how old a source lets its reading get, and the history its trends
   * are drawn from.
   */
  async dashboard(now: Date = new Date()) {
    const [board, all] = await Promise.all([this.runBoard(now), this.t.strategies()]);
    const enabled = new Set(all.filter((s) => s.enabled).map((s) => s.id));
    const strategies = board.strategies.filter((s) => enabled.has(s.id));
    const maxAge: Record<string, number> = {};
    await Promise.all(
      strategies
        .filter((s) => s.source === true && typeof s.version === "string")
        .map(async (s) => {
          const body = (await this.t.manifest(s.version as string))?.body;
          if (!sourceBody(body) || sourceManifestProblems(body).length > 0) return;
          const age = (body as unknown as SourceManifest).run.max_age_secs;
          if (age !== undefined) maxAge[s.id] = age;
        }),
    );
    const cards = (await this.t.cards()).filter((c) => cardProblems(c.card).length === 0);
    const shown = cards.filter((c) => c.shownAt !== null);
    // A trend's window is the card's own: each (source, days) is read once.
    const windows = new Map(strategies.map((s) => [`${s.id} ${TREND_DAYS}`, [s.id, TREND_DAYS]]));
    for (const c of shown) {
      const view = (c.card as unknown as DashboardCard).view;
      if (view.kind === "line" || view.kind === "sparkline")
        windows.set(`${c.source} ${view.days}`, [c.source, view.days]);
    }
    const history = await Promise.all(
      [...windows.values()].map(([id, days]) => this.history(id as string, days as number, now)),
    );
    const drawn = new Set([...enabled, ...shown.map((c) => c.source)]);
    const names = await this.names();
    const view = (c: CardRow) => ({
      card: c.card as unknown as DashboardCard,
      sourceName: names[c.source]?.name ?? c.source,
      submittedBy: c.submittedBy,
      createdAt: c.createdAt,
    });
    return {
      strategies,
      reports: board.reports.filter((r) => drawn.has(r.strategy)),
      maxAge,
      history,
      cards: {
        shown: shown.map(view),
        proposed: cards.filter((c) => c.shownAt === null).map(view),
      },
      now: board.now,
    };
  }

  /**
   * A human's choice to show a proposed card or to remove one, proposed or shown. A card draws
   * only what its source reported and moves nothing, so neither needs a passkey.
   */
  async showCard(id: unknown): Promise<void> {
    if (typeof id !== "string" || !STRATEGY_ID.test(id)) throw notFound(String(id));
    if (!(await this.t.showCard(id)))
      throw bad("no proposed card of this id", "这张卡片不在待确认的卡片里");
  }

  async removeCard(id: unknown): Promise<void> {
    if (typeof id !== "string" || !STRATEGY_ID.test(id)) throw notFound(String(id));
    if (!(await this.t.removeCard(id))) throw bad("no card of this id", "这张卡片已不在看板上");
  }

  /**
   * Where this human put the dashboard's cards. What is kept and is no layout (a hand-made row,
   * a breakpoint since renamed) reads as none, so the page falls back to its default.
   */
  async dashboardLayout(user: string): Promise<StoredLayouts> {
    const out: StoredLayouts = {};
    for (const row of await this.t.layouts(user)) {
      if (!isArranged(row.breakpoint)) continue;
      const items = readPlaced(row.items, row.breakpoint);
      if (items !== null) out[row.breakpoint] = items;
    }
    return out;
  }

  /** A view preference of the human's own: it moves nothing, so it needs no passkey. */
  async saveDashboardLayout(user: string, payload: unknown): Promise<void> {
    const save = readSave(payload);
    if (save === null) throw bad("not a dashboard layout", BAD_LAYOUT);
    await this.t.saveLayout(user, save.breakpoint, save.items as unknown as Json);
  }

  /** 恢复默认布局: every card goes back to its default place, on every breakpoint. */
  async resetDashboardLayout(user: string): Promise<void> {
    await this.t.clearLayouts(user);
  }

  /** 刷新: asks a strategy for a new report. It moves nothing, so it needs no passkey. */
  async askReport(id: unknown): Promise<void> {
    const s = typeof id === "string" && STRATEGY_ID.test(id) ? await this.strategy(id) : null;
    if (s === null || s.kind !== "agent") throw notFound(String(id));
    await this.t.askReport(s.id);
  }

  /** The latest orders of every strategy, or of one, for the run pages. */
  async recentOrders(strategy?: string): Promise<RecentOrder[]> {
    if (strategy !== undefined && !STRATEGY_ID.test(strategy)) throw notFound(strategy);
    const orders = await this.t.recentOrders(strategy === undefined ? 10 : 20, strategy);
    const rejected = new Set(
      (
        await this.t.rejections(
          "item",
          orders.map((o) => o.item),
        )
      ).map((r) => r.target),
    );
    return orders.map((o) => ({ ...o, rejected: rejected.has(o.item) }));
  }

  async humanOrders(id: string): Promise<OrderView[]> {
    const s = STRATEGY_ID.test(id) ? await this.strategy(id) : null;
    // A data source places no order, so it has no order list to show, not an empty one.
    if (s === null || (await this.sources()).has(s.id)) throw notFound(id);
    return this.recent(s.id);
  }

  // An agent, through the console's MCP endpoint ---------------------------------------------

  async agentStrategies(agent: string) {
    return this.listed(
      (await this.t.strategies()).filter((s) => s.kind === "agent" && s.agent === agent),
    );
  }

  async agentStrategy(agent: string, id: unknown) {
    return this.detail(await this.owned(id, agent));
  }

  /**
   * What one of the agent's strategies or data sources last reported of itself, and the reports
   * kept of it over the last `days`.
   */
  async agentReport(agent: string, id: unknown, days: unknown, now: Date = new Date()) {
    const s = await this.owned(id, agent);
    const n = days === undefined ? TREND_DAYS : days;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > HISTORY_DAYS)
      throw bad(`days: a whole number from 1 to ${HISTORY_DAYS}`);
    const kept = (await this.t.reports()).find((r) => r.strategy === s.id);
    const since = new Date(now.getTime() - n * 86_400_000);
    return {
      strategy: s.id,
      report: kept?.report ?? null,
      made_at: kept?.madeAt ?? null,
      days: n,
      history: (await this.t.reportHistory(s.id, since, TREND_POINTS)).map((h) => ({
        made_at: h.madeAt,
        report: h.report,
      })),
    };
  }

  /**
   * An agent's proposal of a dashboard card over one of its own strategies or sources. Stored as
   * proposed: the dashboard draws it only once a human chose to show it.
   */
  async submitCard(agent: string, payload: unknown): Promise<{ id: string; status: "proposed" }> {
    const card = object(payload) ? payload.card : undefined;
    const problems = cardProblems(card);
    if (problems.length > 0) throw bad(`not a card: ${problems[0]}`);
    const c = card as DashboardCard;
    await this.owned(c.source, agent);
    const mine = (await this.t.cards()).filter((x) => x.submittedBy === agent);
    if (!mine.some((x) => x.id === c.id) && mine.length >= this.limits.maxCards) {
      throw forbidden(
        `this agent has ${this.limits.maxCards} cards, the most it may; ask a human to remove one or raise AGENT_MAX_CARDS`,
      );
    }
    if (!(await this.t.proposeCard(c.id, c.source, c as unknown as Json, agent))) {
      throw forbidden(
        `card id ${c.id} is taken: it is another agent's, or a human is showing it and only they can remove it`,
      );
    }
    return { id: c.id, status: "proposed" };
  }

  async agentManifest(agent: string, h: unknown): Promise<StoredManifest> {
    const stored = await this.t.manifest(hash(h));
    if (stored === null) throw notFound(String(h));
    await this.owned(stored.strategy, agent);
    return stored;
  }

  async agentContent(agent: string, kind: "code_bundle", h: unknown) {
    const found = (await this.t.submitted(kind, hash(h), agent))
      ? await this.t.content(kind, h as string)
      : null;
    if (found === null) throw notFound(String(h));
    return found;
  }

  private async room(agent: string): Promise<void> {
    if ((await this.t.storedBy(agent)) >= this.limits.maxStored) {
      throw forbidden(
        `this agent has stored ${this.limits.maxStored} versions, the most it may; ask a human to raise AGENT_MAX_STORED`,
        `已存的版本数已到上限 ${this.limits.maxStored} 个（AGENT_MAX_STORED）`,
      );
    }
  }

  async submitBundle(agent: string, payload: unknown) {
    const bundle = object(payload) ? payload.bundle : undefined;
    const problems = bundleProblems(bundle);
    if (problems.length > 0)
      throw bad(`not a code bundle: ${problems[0]}`, `代码包格式不对：${problems[0]}`);
    const h = bundleHash(bundle as CodeBundle);
    if (!(await this.t.submitted("code_bundle", h, agent))) await this.room(agent);
    await this.t.insertContent("code_bundle", h, bundle as Json, agent);
    return { hash: h };
  }

  /**
   * Store a manifest version: a strategy's name, title, description and, when it runs on the
   * service, its code, submitted first; or a data source's, which always has code, with when it
   * reads and whether it is handed a read-only key. Where it runs and its keys are chosen when
   * a human enables it. A strategy and a data source share the ids and the `strategies` rows.
   */
  async submitManifest(agent: string, payload: unknown) {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const problems = anyManifestProblems(payload.manifest);
    if (problems.length > 0)
      throw bad(`not a manifest: ${problems[0]}`, `策略描述格式不对：${problems[0]}`);
    const m = payload.manifest as AnyManifest;
    const all = await this.t.strategies();
    const existing = all.find((s) => s.id === m.id) ?? null;
    if (existing !== null && (existing.kind !== "agent" || existing.agent !== agent)) {
      throw forbidden(`strategy id ${m.id} is taken`, `策略 ID ${m.id} 已被占用`);
    }
    // An id keeps its kind: what enables it, and what its versions are compared with, follow it.
    const earlier = existing === null ? [] : await this.t.manifestsOf(m.id);
    if (earlier.some((e) => current(e.body) && sourceBody(e.body) !== isSource(m))) {
      throw isSource(m)
        ? forbidden(
            `${m.id} is a strategy: a data source needs an id of its own`,
            `${m.id} 是策略，数据源须另用一个 ID`,
          )
        : forbidden(
            `${m.id} is a data source: a strategy needs an id of its own`,
            `${m.id} 是数据源，策略须另用一个 ID`,
          );
    }
    if (
      existing === null &&
      all.filter((s) => s.agent === agent).length >= this.limits.maxStrategies
    ) {
      throw forbidden(
        `this agent has ${this.limits.maxStrategies} strategies, the most it may; ask a human to raise AGENT_MAX_STRATEGIES`,
        `策略数量已到上限 ${this.limits.maxStrategies} 个（AGENT_MAX_STRATEGIES）`,
      );
    }
    const h = manifestHash(m as Manifest);
    if ((await this.t.manifest(h)) === null) await this.room(agent);
    if (
      isHosted(m as Manifest) &&
      !(await this.t.submitted("code_bundle", m.code?.hash ?? "", agent))
    ) {
      throw bad("code: submit the code bundle first", "须先提交代码包");
    }
    if (existing === null) {
      await this.t.createAgentStrategy(m.id, agent);
      const created = await this.strategy(m.id);
      if (created === null || created.agent !== agent)
        throw forbidden(`strategy id ${m.id} is taken`, `策略 ID ${m.id} 已被占用`);
    }
    await this.t.insertManifest(h, m.id, m as unknown as Json, agent);
    return { hash: h };
  }

  /** Ask a human to look at a manifest; this enables nothing. */
  async requestEnable(agent: string, payload: unknown) {
    if (!object(payload)) throw bad("expected an object", "请求格式不对");
    const { strategy, manifest } = payload;
    if (
      typeof strategy !== "string" ||
      !STRATEGY_ID.test(strategy) ||
      typeof manifest !== "string"
    ) {
      throw bad("expected strategy and manifest", "请求须写明策略和策略描述");
    }
    const s = await this.owned(strategy, agent);
    const stored = await this.t.manifest(hash(manifest));
    if (stored === null || stored.strategy !== s.id) throw notFound(manifest);
    if (!current(stored.body))
      throw bad(
        "this manifest's format is retired; submit a new one",
        "这个策略描述的格式已停用，请提交新的",
      );
    if (await this.rejectedManifest(manifest as string)) {
      throw forbidden(
        "a human rejected this version; submit a new one to be reviewed",
        "这个版本已被拒绝，请提交新版本再审核",
      );
    }
    await this.t.insertEnableRequest(s.id, manifest, agent);
    return { strategy: s.id, manifest };
  }

  /**
   * An order request of a remote strategy: written to the item store as the order's first
   * state, for the strategy's host to take up. Answers with the outcome when the host decides
   * within a few seconds, else with "requested"; the agent reads the rest by request id.
   */
  async submitOrderRequest(agent: string, payload: unknown): Promise<OrderView> {
    const request = object(payload) ? payload.request : undefined;
    const problems = orderRequestProblems(request);
    if (problems.length > 0) throw bad(`not an order request: ${problems[0]}`);
    const r = request as { strategy: string; request_id: string };
    const s = await this.owned(r.strategy, agent);
    const manifest = await this.approvedManifest(s);
    if (!s.enabled || manifest === null) {
      throw forbidden(`${s.id} is not live: a human has not approved it`);
    }
    if (isSource(manifest)) {
      throw forbidden(`${s.id} is a data source: it places no order`);
    }
    if (isHosted(manifest)) {
      throw forbidden(`${s.id} is hosted: its code sends its own orders`);
    }
    const earlier = await this.t.orderRequest(s.id, r.request_id);
    if (earlier === null) {
      if ((await this.t.waitingOf(agent)) >= this.limits.maxWaiting) {
        throw forbidden(
          `${this.limits.maxWaiting} of your order requests wait for their host; wait for their answers`,
        );
      }
      await this.t.insertOrderRequest(s.id, r.request_id, agent, request as Json);
    }
    const stored = earlier ?? (await this.t.orderRequest(s.id, r.request_id));
    if (stored === null || canonicalize(stored.body) !== canonicalize(request)) {
      throw bad(`request_id ${r.request_id} was used for another request`);
    }
    for (let waited = 0; ; waited += ANSWER_POLL_MS) {
      const view = await this.view(s.id, r.request_id);
      if (view !== null && view.status !== "requested") return view;
      if (waited >= ANSWER_WAIT_MS) return view ?? requestView(stored);
      await this.sleep(ANSWER_POLL_MS);
    }
  }

  async agentOrder(agent: string, strategy: unknown, requestId: unknown): Promise<OrderView> {
    const s = await this.owned(strategy, agent);
    const view = typeof requestId === "string" ? await this.view(s.id, requestId) : null;
    if (view === null) throw notFound(String(requestId));
    return view;
  }

  async agentOrders(agent: string, strategy: unknown): Promise<OrderView[]> {
    return this.recent((await this.owned(strategy, agent)).id);
  }

  /** An order by its request id: its item and the signer's receipts, or the request alone. */
  private async view(strategy: string, requestId: string): Promise<OrderView | null> {
    const written = await this.t.itemByRequest(strategy, requestId);
    if (written !== null) {
      const [refused] = await this.t.rejections("item", [written.id]);
      return itemView(written, await this.t.receiptsOf([written.id]), refused);
    }
    const asked = await this.t.orderRequest(strategy, requestId);
    return asked === null ? null : requestView(asked);
  }

  /** The strategy's latest orders and the requests no item answers for, newest first. */
  private async recent(strategy: string): Promise<OrderView[]> {
    const written = await this.t.itemsOf(strategy, RECENT);
    const ids = written.map((w) => w.id);
    const receipts = await this.t.receiptsOf(ids);
    const refused = new Map((await this.t.rejections("item", ids)).map((r) => [r.target, r]));
    const answered = new Set(written.map((w) => w.requestId));
    const views = [
      ...written.map((w) => ({
        at: w.submittedAt,
        view: itemView(w, receipts, refused.get(w.id)),
      })),
      ...(await this.t.orderRequestsOf(strategy, RECENT))
        .filter((r) => !answered.has(r.requestId))
        .map((r) => ({ at: r.requestedAt, view: requestView(r) })),
    ];
    return views
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .slice(0, RECENT)
      .map((v) => v.view);
  }
}

/** A console label: trimmed, at most 64 characters; empty is none. */
function labelOf(raw: unknown): string | null {
  if (typeof raw !== "string") throw bad("a name is text", "名称须为文本");
  const name = raw.trim();
  if (name.length > 64) throw bad("a name is at most 64 characters", "名称最多 64 个字符");
  return name === "" ? null : name;
}
