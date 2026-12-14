// What the console does with the databases, for a signed-in human and for an agent it has
// authenticated: the checks the engine's control API made before (decision D12 of epic #40),
// over the rows of `tables.ts`. Nothing here approves, puts live or enters a key: the
// supervisor and the signing machine verify every passkey over every row themselves, and a
// remote strategy's host judges every order request with its own gate.
import canonicalize from "canonicalize";
import { parse } from "yaml";
import {
  bundleHash,
  bundleProblems,
  isHosted,
  libraryKeyProblems,
  limitChangeProblems,
  manifestHash,
  manifestProblems,
  orderRequestProblems,
  pauseRequestProblems,
  registrationProblems,
  resumeProblems,
  subaccountUidProblem,
  type CodeBundle,
  type LibraryKeyRequest,
  type Manifest,
  type RegistrationBody,
  type ResumeBody,
} from "@sunshine/signer/contracts";
import { envOf, type Env } from "../env.ts";
import type { Json } from "../json.ts";
import type { LibraryKey } from "../library.ts";
import { positionChange, type ApprovalContext } from "../approval-context.ts";
import {
  compareDecimal,
  TUNABLE,
  type LimitChangeBody,
  type LimitRow,
  type LimitsPage,
  type Tunable,
} from "../limits.ts";
import type { StrategyName } from "./manifests.ts";
import { heldContracts, publishSecsOf, type LiveStrategy } from "../run-board.ts";
import { signerDecimal } from "../requests.ts";
import { curveOf, isRange, midnight, RANGES } from "../run-history.ts";
import {
  deriveState,
  stateText,
  runs,
  type Decision,
  type StateFacts,
  type StrategyState,
} from "../strategy-state.ts";
import type {
  Assertion,
  ConsoleTables,
  OrderRequestRow,
  HeldItem,
  PendingItem,
  RecentOrder,
  ReceiptRow,
  RegistrationRow,
  Rejection,
  StoredManifest,
  StrategyRow,
  WrittenItem,
} from "./tables.ts";

export type Status = 400 | 403 | 404;

export type { StrategyName } from "./manifests.ts";

/** A request refused, with what the caller may be told. */
export class Refusal extends Error {
  readonly status: Status;

  constructor(status: Status, message: string) {
    super(message);
    this.status = status;
  }
}

const bad = (m: string) => new Refusal(400, m);
const forbidden = (m: string) => new Refusal(403, m);
const notFound = (m: string) => new Refusal(404, `not found: ${m}`);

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
/** The risk file whose values are every strategy's caps (config/risk.yaml). */
const RISK = "risk.yaml";
const RECENT = 100;
/** How many changes of trading state a run page lists. */
const STATE_HISTORY = 20;
/**
 * How long the equity history read for the run pages is kept before it is read again: the
 * trend has a point an hour and the curve's finest step is five minutes, so the 15 s refresh
 * of the pages reads only what changes that fast (accounts, states, orders).
 */
const HISTORY_KEPT_MS = 5 * 60_000;
// An order request's answer waits this long for its host; then the agent reads it later.
const ANSWER_WAIT_MS = 5000;
const ANSWER_POLL_MS = 200;

export interface Limits {
  maxStrategies: number;
  maxStored: number;
  maxWaiting: number;
}

export function limitsFromEnv(): Limits {
  const n = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
  return {
    maxStrategies: n("AGENT_MAX_STRATEGIES", 20),
    maxStored: n("AGENT_MAX_STORED", 500),
    maxWaiting: n("AGENT_MAX_IN_FLIGHT_ORDERS", 4),
  };
}

const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function hash(value: unknown): string {
  if (typeof value !== "string" || !HASH.test(value)) throw bad("bad hash");
  return value;
}

export function agentId(value: unknown): string {
  if (typeof value !== "string" || !AGENT_ID.test(value)) throw bad("bad agent identity");
  return value;
}

export function assertion(value: unknown): Assertion {
  if (!object(value)) throw bad("missing assertion");
  const clean = {} as Assertion;
  for (const f of ASSERTION_FIELDS) {
    const v = value[f];
    if (typeof v !== "string" || v === "" || v.length > MAX_FIELD) {
      throw bad(`bad assertion field ${f}`);
    }
    clean[f] = v;
  }
  return clean;
}

/** The human's optional reason for a rejection: trimmed, and null when there is none. */
export function rejectionReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw bad("bad reason");
  const reason = value.trim();
  if (reason.length > MAX_REASON) throw bad(`reason: more than ${MAX_REASON} characters`);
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
  state: StrategyState,
  running = false,
  legacy = false,
  name: string = s.id,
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
      // As the supervisor decides it, from the same facts (contracts/strategy_states.json `runs`).
      running,
      state: { ...state },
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

/** A retired row is listed apart and never runs. */
function stateFrom(facts: StateFacts | null): StrategyState {
  return facts === null ? { state: "taken_off" } : deriveState(facts);
}

/** The manifest format of #77; older ones are retired. */
const current = (body: Json): boolean =>
  typeof body === "object" && body !== null && !Array.isArray(body) && body.version === 2;

/** The caps of the release's risk file, by limit; empty when it cannot be read. */
export function capsOf(text: string | null): Partial<Record<Tunable, string>> {
  if (text === null) return {};
  let doc: unknown;
  try {
    doc = parse(text, { version: "1.1" });
  } catch {
    return {};
  }
  if (!object(doc)) return {};
  const caps: Partial<Record<Tunable, string>> = {};
  for (const limit of TUNABLE) {
    const v = doc[limit];
    // In the contract's form ("2.0" is "2"), as a change and the supervisor's row write it.
    if (typeof v === "string" || typeof v === "number") caps[limit] = signerDecimal(String(v));
  }
  return caps;
}

const DECIDED = new Set(["held", "applied", "undone", "refused"]);

/**
 * A registration as a fact of a strategy's state: an enable names the hash of the manifest it
 * carries, a disable the hash it takes off, each with what the signer decided about it. One the
 * console cannot read is no fact.
 */
const decisionFact = (d: RegistrationRow["decision"]): Decision | null =>
  d !== null && DECIDED.has(d.status) ? (d as Decision) : null;

function registrationFact(r: RegistrationRow | null): StateFacts["registration"] {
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

/** One order for its page, whatever became of it (`ConsoleService.order`). */
export type OrderStory = PendingItem & {
  rejected: Rejected | null;
  receipts: ReceiptRow[];
  undone: boolean;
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
  /** Slow reads kept for `HISTORY_KEPT_MS`, by what they read. */
  private readonly kept = new Map<string, { at: number; value: Promise<unknown> }>();

  constructor(
    tables: ConsoleTables,
    limits: Limits = limitsFromEnv(),
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
  ) {
    this.t = tables;
    this.limits = limits;
    this.sleep = sleep;
  }

  /**
   * `read()` at most once per `HISTORY_KEPT_MS` for the same `key`, as long as what was read is
   * `complete`. `complete` is asked again on each use, so a kept read that lacks a host which has
   * reported since (its first samples) is read again at once. A failed read is not kept.
   */
  private async keep<T>(
    key: string,
    now: Date,
    read: () => Promise<T>,
    complete: (value: T) => boolean,
  ): Promise<T> {
    const t = now.getTime();
    for (const [k, v] of this.kept) {
      if (t - v.at >= HISTORY_KEPT_MS || t < v.at) this.kept.delete(k);
    }
    const hit = this.kept.get(key);
    if (hit !== undefined) {
      const seen = await (hit.value as Promise<T>).then(
        (v) => ({ v }),
        () => null,
      );
      if (seen !== null && complete(seen.v)) return seen.v;
    }
    const entry = { at: t, value: read() };
    this.kept.set(key, entry);
    try {
      return (await entry.value) as T;
    } catch (e) {
      if (this.kept.get(key) === entry) this.kept.delete(key);
      throw e;
    }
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
   * version is stored as its hash says; else its id. With the number of that version.
   */
  async names(): Promise<Record<string, StrategyName>> {
    const [newest, order] = await Promise.all([this.t.newestManifests(), this.versions()]);
    const names: Record<string, StrategyName> = {};
    for (const m of newest) {
      const body = m.body as unknown as Manifest;
      const sound =
        manifestProblems(body).length === 0 &&
        body.id === m.strategy &&
        manifestHash(body) === m.hash;
      names[m.strategy] = {
        name: sound ? body.title : m.strategy,
        newest: order.get(m.strategy)?.length ?? 1,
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

  private async approvedManifest(s: StrategyRow): Promise<Manifest | null> {
    if (s.kind !== "agent" || s.approvedHash === null) return null;
    const stored = await this.t.manifest(s.approvedHash);
    return stored === null ? null : (stored.body as unknown as Manifest);
  }

  /** Another agent's strategy reads as missing: an agent learns nothing of it. */
  private async owned(id: unknown, agent: string): Promise<StrategyRow> {
    const s = typeof id === "string" ? await this.strategy(id) : null;
    if (s === null || s.kind !== "agent" || s.agent !== agent) throw notFound(String(id));
    return s;
  }

  private async detail(s: StrategyRow) {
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
    const facts = await this.factsOf(s);
    const state = stateFrom(facts);
    const account = (await this.t.accounts()).find((a) => a.strategy === s.id);
    const name = (await this.names())[s.id]?.name;
    return {
      ...strategyJson(s, state, facts !== null && runs(facts), facts === null, name),
      state,
      versions,
      // The latest passkey-signed decision about it, for the review page's story.
      registration: registrationView(await this.t.latestRegistration(s.id)),
      // What its host last reported holding: a strategy is taken off only once it holds none.
      holds: heldContracts(account?.positions ?? []) > 0,
    };
  }

  private async listed(rows: StrategyRow[]) {
    const names = await this.names();
    return Promise.all(
      rows.map(async (s) => {
        const facts = await this.factsOf(s);
        const name = names[s.id]?.name;
        return strategyJson(
          s,
          stateFrom(facts),
          facts !== null && runs(facts),
          facts === null,
          name,
        );
      }),
    );
  }

  /**
   * The facts of a strategy's state: the strategy list, its requests and registration; null for
   * a retired row, or an agent strategy with only manifests of the retired format.
   */
  private async factsOf(s: StrategyRow): Promise<StateFacts | null> {
    if (s.kind !== "agent") return null;
    const stored = await this.t.manifestsOf(s.id);
    const readable = new Set(stored.filter((m) => current(m.body)).map((m) => m.hash));
    if (stored.length > 0 && readable.size === 0) return null;
    const refused = await this.rejectedManifests([...readable]);
    // A version the human rejected is asked no longer (contracts/strategy_states.json `requests`).
    const requests = (await this.t.enableRequests())
      .filter((r) => r.strategy === s.id && readable.has(r.manifest) && !refused.has(r.manifest))
      .map((r) => ({ manifest: r.manifest, requestedAt: r.requestedAt }));
    return {
      enabled: s.enabled,
      approved: s.approvedHash,
      requests,
      registration: registrationFact(await this.t.latestRegistration(s.id)),
      approval: decisionFact(
        s.approvedRegistration === null ? null : await this.t.decisionOn(s.approvedRegistration),
      ),
    };
  }

  // The human's console --------------------------------------------------------------------

  async listStrategies() {
    return this.listed(await this.t.strategies());
  }

  async humanStrategy(id: string) {
    const s = STRATEGY_ID.test(id) ? await this.strategy(id) : null;
    return s === null ? null : this.detail(s);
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
  async enableRequests() {
    const approved = new Map(
      (await this.t.strategies()).filter((s) => s.enabled).map((s) => [s.id, s.approvedHash]),
    );
    const [requests, order] = await Promise.all([this.t.enableRequests(), this.versions()]);
    const refused = await this.rejectedManifests([...new Set(requests.map((r) => r.manifest))]);
    return requests.map((r) => {
      const versions = order.get(r.strategy) ?? [];
      const at = versions.indexOf(r.manifest);
      return {
        ...r,
        live: approved.get(r.strategy) === r.manifest,
        // A version the human rejected is asked no longer; the approvals list shows it so.
        rejected: refused.has(r.manifest),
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
   * Orders the human approved that the signer still holds (#72), with the hold as this console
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
   * An undo of an order's approval in its hold, by the human named (#72): recorded in
   * request_undos under the item's id, with no signature, and the signer voids the order if it
   * still holds it. Only an order the signer still holds can be undone here.
   */
  async undoApproval(item: unknown, by: string): Promise<void> {
    if (typeof item !== "string" || !HASH.test(item)) throw bad("bad item id");
    if (by.trim() === "") throw bad("an undo names who undid it");
    if (!(await this.t.heldItems()).some((h) => h.id === item)) {
      throw bad("this order is no longer in its hold");
    }
    await this.t.insertUndo(item, by);
  }

  /**
   * One order for its page, whatever became of it: the item, the human's rejection, the
   * signer's receipts in order, whether the human undid its approval, the hold as this console
   * estimates it, and the strategy it belongs to as a person names it.
   */
  async order(item: string, now: Date = new Date()): Promise<OrderStory | null> {
    if (!HASH.test(item)) throw bad("bad item id");
    const found = await this.t.item(item);
    if (found === null) return null;
    const [[refused], receipts, held] = await Promise.all([
      this.t.rejections("item", [item]),
      this.t.receiptsOf([item]),
      this.t.heldItems(),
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
      holdSecs: approvalHoldSecs(),
      now: now.toISOString(),
      strategy,
    };
  }

  /** An item waiting for approval, or one the human rejected; null for anything else. */
  async getPending(item: string): Promise<ReviewedItem | null> {
    if (!HASH.test(item)) throw bad("bad item id");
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
   * strategy's host last reported it, and its opens today against the cap in force.
   */
  async pendingContext(item: string, now: Date = new Date()): Promise<ApprovalContext> {
    const found = await this.getPending(item);
    if (found === null) throw notFound(item);
    const body = found.body as {
      strategy?: unknown;
      action?: { order?: { instrument: string; side: string; size: string } };
    };
    const id = typeof body.strategy === "string" ? body.strategy : null;
    const order = body.action?.order;
    const account =
      id === null ? undefined : (await this.t.accounts()).find((a) => a.strategy === id);
    const position = order === undefined ? null : positionChange(account?.positions ?? [], order);
    const s = id === null ? null : await this.strategy(id);
    if (s === null || s.kind !== "agent" || !s.enabled) return { position, today: null };
    const limits = (await this.live(s)).limits;
    if (limits === null) return { position, today: null };
    const opens = await this.t.opensAcceptedOn(now.toISOString().slice(0, 10));
    return { position, today: { used: opens[s.id] ?? 0, cap: limits.maxOrdersPerDay } };
  }

  async approve(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const item = payload.item;
    if (typeof item !== "string" || !HASH.test(item)) throw bad("bad item id");
    const clean = assertion(payload.assertion);
    const found = await this.getPending(item);
    if (found === null) throw notFound(item);
    if (found.rejected !== null) throw forbidden("a human rejected this item");
    await this.t.insertApproval(item, clean);
  }

  /**
   * The signed-in human refuses an item waiting for approval. Only tightening: the console
   * offers it no approval after this, and nothing is written where the signer reads. Refused
   * once anything was decided about it.
   */
  async rejectItem(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const item = payload.item;
    if (typeof item !== "string" || !HASH.test(item)) throw bad("bad item id");
    const reason = rejectionReason(payload.reason);
    const found = await this.getPending(item);
    if (found === null) throw notFound(item);
    if (found.rejected !== null) throw bad("already rejected");
    if (await this.t.approved(item)) throw bad("already approved");
    if (!(await this.t.insertRejection("item", item, reason, user))) {
      throw bad("already rejected");
    }
  }

  /**
   * The signed-in human refuses a version an agent asked to have enabled: it leaves the list,
   * and neither the human's console nor the agent can ask for it again. Refused once a passkey
   * approval of it is with the signer, or when nothing asks for it.
   */
  async rejectManifest(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const h = payload.manifest;
    if (typeof h !== "string" || !HASH.test(h)) throw bad("bad manifest hash");
    const reason = rejectionReason(payload.reason);
    const stored = await this.t.manifest(h);
    const s = stored === null ? null : await this.strategy(stored.strategy);
    if (stored === null || s === null || s.kind !== "agent") throw notFound(h);
    if (await this.rejectedManifest(h)) throw bad("already rejected");
    const waiting = (await this.enableRequests()).some(
      (r) => r.strategy === s.id && r.manifest === h && !r.live && r.latest && !r.rejected,
    );
    if (!waiting) throw bad("no request waits for this version");
    const signed = registrationFact(await this.t.latestRegistration(s.id));
    // A passkey approval the signer has not refused or undone goes ahead whatever the console
    // says: the version is decided.
    const ahead = signed?.decision == null || ["held", "applied"].includes(signed.decision.status);
    if (signed?.action === "enable" && signed.manifest === h && ahead) {
      throw bad("already approved");
    }
    if (!(await this.t.insertRejection("manifest", h, reason, user))) {
      throw bad("already rejected");
    }
  }

  /**
   * A human's decision to put a strategy live or take it off; both machines check it again. An
   * enable names where it trades and its two library keys, both of one subaccount, which no
   * other enabled strategy trades on.
   */
  async register(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const registration = payload.registration;
    const clean = assertion(payload.assertion);
    const body = object(registration) ? registration.body : undefined;
    if (!object(body) || body.version !== 3) {
      throw bad("this version is retired: an enable names the strategy's env and two keys");
    }
    const problems = registrationProblems(registration);
    if (problems.length > 0) throw bad(`not a registration: ${problems[0]}`);
    const r = registration as { id: string; body: RegistrationBody };
    const all = await this.t.strategies();
    const s = all.find((x) => x.id === r.body.strategy) ?? null;
    if (s === null || s.kind !== "agent") throw notFound(r.body.strategy);
    if (r.body.action === "enable") {
      if (r.body.item_public_key !== s.itemPublicKey) {
        throw bad("item key does not match the strategy's");
      }
      const h = manifestHash(r.body.manifest);
      if (await this.rejectedManifest(h)) throw forbidden("a human rejected this version");
      const versions = (await this.versions()).get(s.id) ?? [];
      if (versions.includes(h) && versions.at(-1) !== h) {
        throw forbidden(
          `v${versions.indexOf(h) + 1} was overtaken by v${versions.length}: only the newest version may be enabled`,
        );
      }
      const stored = await this.t.manifest(h);
      if (
        stored === null ||
        stored.strategy !== s.id ||
        canonicalize(stored.body) !== canonicalize(r.body.manifest)
      ) {
        throw bad("manifest is not the one stored");
      }
      const held = Object.fromEntries(
        all
          .filter((x) => x.enabled && x.subaccountUid !== null)
          .map((x) => [x.id, x.subaccountUid as string]),
      );
      const taken = subaccountUidProblem(r.body, held);
      if (taken !== null) throw bad(taken);
      const keys = await this.t.libraryKeys();
      const enable = r.body;
      for (const [role, holder] of [
        ["trade", "signer"],
        ["read", "supervisor"],
      ] as const) {
        const k = keys.find((x) => x.holder === holder && x.keyId === enable.keys[role]);
        if (k === undefined || k.state !== "stored") throw bad(`${role} key: not in the library`);
        if (k.uid !== r.body.subaccount_uid) {
          throw bad(`${role} key: not of subaccount uid ${r.body.subaccount_uid}`);
        }
        if (k.bound !== null && k.bound.strategy !== s.id) {
          throw bad(`${role} key: serves ${k.bound.strategy}`);
        }
      }
    } else if (r.body.manifest_hash !== s.approvedHash) {
      throw bad("names a manifest that is not the live one");
    }
    await this.t.insertRegistration(r.id, s.id, r.body as unknown as Json, clean);
  }

  /** Which approval passkey the engine and the signer each say they have. */
  approvalPasskeys() {
    return this.t.approvalPasskeys();
  }

  /** What a human may resume: the engine's tightened strategies and the signer's own state. */
  async resumable() {
    const [engine, signer] = await Promise.all([this.t.tightened(), this.t.signerStatus()]);
    return { engine, signer };
  }

  /**
   * A human's passkey-signed resume. Written only while the state it names is still the one
   * shown; the supervisor or the signer verifies the passkey and checks the state again.
   */
  async resume(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const clean = assertion(payload.assertion);
    const problems = resumeProblems(payload.resume);
    if (problems.length > 0) throw bad(`not a resume: ${problems[0]}`);
    const r = payload.resume as { id: string; body: ResumeBody };
    if (r.body.target === "engine") {
      const { strategy, from, seen } = r.body;
      const now = (await this.t.tightened()).find((s) => s.strategy === strategy);
      if (now === undefined) throw bad(`${strategy} is not halted or reducing`);
      if (now.state !== from || now.reason !== seen) throw bad("the state has changed since");
    } else {
      const now = await this.t.signerStatus();
      if (now?.state !== "tighten_only") throw bad("the signer is not in tighten-only");
      if (now.reason !== r.body.seen) throw bad("the state has changed since");
    }
    await this.t.insertResume(r.id, r.body.target, r.body as unknown as Json, clean);
  }

  // Pause, close and undo (#72) ----------------------------------------------------------------

  /**
   * What a run page's buttons need: whether new positions are paused, the latest requests with
   * what became of each, and the hold as this console estimates it (`APPROVAL_HOLD_SECONDS`, as
   * the engine's): the page counts it down, then waits for the signer and the engine to say. The
   * signer and the supervisor each start their own hold when they read the request.
   */
  async controls(strategy: string, now: Date = new Date()) {
    const holdSecs = approvalHoldSecs();
    const [paused, requests] = await Promise.all([
      this.t.paused(strategy),
      this.t.latestRequests(strategy, 4),
    ]);
    return { paused, holdSecs, requests, now: now.toISOString() };
  }

  /**
   * A human's passkey-signed pause or resume of a live strategy's new positions, or its close
   * (立刻平仓): a pause of opening and a request to the strategy to close what it holds, each
   * close an order the human approves. The console never writes strategy_pause or
   * strategy_close_requests: the supervisor does, after its own check.
   */
  async pauseRequest(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const clean = assertion(payload.assertion);
    const problems = pauseRequestProblems(payload.request);
    if (problems.length > 0) throw bad(`not a pause request: ${problems[0]}`);
    const r = payload.request as { id: string; body: { strategy: string; action: string } };
    await this.liveStrategy(r.body.strategy);
    const paused = await this.t.paused(r.body.strategy);
    if (r.body.action === "pause" && paused) throw bad(`${r.body.strategy} is paused already`);
    if (r.body.action === "resume" && !paused) throw bad(`${r.body.strategy} is not paused`);
    await this.t.insertPauseRequest(r.id, r.body.strategy, r.body as unknown as Json, clean);
  }

  /**
   * An undo of a request in its hold, by the human named: no signature, since an undo only keeps
   * things as they were. Recorded once; one that arrives after a hold ended changes nothing.
   */
  async undoRequest(request: unknown, by: string): Promise<void> {
    if (typeof request !== "string" || !/^[0-9a-f]{64}$/.test(request)) {
      throw bad("not a request id");
    }
    if (by.trim() === "") throw bad("an undo names who undid it");
    await this.t.insertUndo(request, by);
  }

  // The parameter page (#77) ----------------------------------------------------------------------

  /** The caps of the release's risk file. */
  private async caps(): Promise<Partial<Record<Tunable, string>>> {
    return capsOf((await this.t.riskFile(RISK))?.text ?? null);
  }

  /** One strategy's limits as its parameter page shows them: the cap and the value set. */
  private async limitRows(strategy: string): Promise<LimitRow[]> {
    const [caps, set] = await Promise.all([this.caps(), this.t.limitsSet(strategy)]);
    return TUNABLE.filter((limit) => caps[limit] !== undefined).map((limit) => {
      const r = set.find((x) => x.limit === limit);
      return {
        limit,
        cap: caps[limit] as string,
        inForce: r?.inForce ?? null,
        setAt: r?.setAt ?? null,
      };
    });
  }

  /**
   * One strategy's limits as its parameter page shows them: the cap from the release's risk
   * file, and the value set on this page as the supervisor keeps it (strategy_limits).
   */
  async tunables(strategy: string, now: Date = new Date()): Promise<LimitsPage> {
    const s = await this.strategy(strategy);
    if (s === null || s.kind !== "agent") throw notFound(strategy);
    const [rows, changes] = await Promise.all([
      this.limitRows(strategy),
      this.t.latestLimitChanges(strategy, 6),
    ]);
    return {
      strategy,
      live: s.enabled,
      rows,
      changes,
      holdSecs: approvalHoldSecs(),
      now: now.toISOString(),
    };
  }

  /**
   * A human's change to one limit of a live strategy, stored for the supervisor, which decides.
   * A lowering of the value in force is stored unsigned and applies at once; anything else
   * needs the passkey, and the supervisor verifies and holds it. The console refuses here only
   * what the supervisor would refuse anyway, so the human hears it now.
   */
  async limitChange(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const problems = limitChangeProblems(payload.request);
    if (problems.length > 0) throw bad(`not a limit change: ${problems[0]}`);
    const r = payload.request as { id: string; body: LimitChangeBody };
    const b = r.body;
    await this.liveStrategy(b.strategy);
    const row = (await this.limitRows(b.strategy)).find((x) => x.limit === b.limit);
    if (row === undefined) throw bad(`${b.limit} has no cap in ${RISK}`);
    if (compareDecimal(b.value, row.cap) > 0) throw bad(`${b.limit} is over its cap ${row.cap}`);
    let signed: Assertion | null = null;
    if (payload.assertion === undefined || payload.assertion === null) {
      const inForce = row.inForce ?? row.cap;
      if (compareDecimal(b.value, inForce) === 0) {
        throw bad(`${b.limit} is ${inForce} in force already`);
      }
      if (compareDecimal(b.value, inForce) > 0) {
        throw bad(`a raise needs the passkey: ${b.limit} is ${inForce} in force`);
      }
    } else {
      signed = assertion(payload.assertion);
    }
    await this.t.insertLimitChange(r.id, b.strategy, b as unknown as Json, signed);
  }

  private async liveStrategy(id: string): Promise<void> {
    const s = await this.strategy(id);
    if (s === null || s.kind !== "agent" || !s.enabled) throw bad(`${id} is not a live strategy`);
  }

  // The key library --------------------------------------------------------------------------

  /** Every library key its holders reported on, and the names given to sub-accounts here. */
  async library(): Promise<{ keys: LibraryKey[]; subaccounts: Record<string, string> }> {
    const [keys, subaccounts] = await Promise.all([this.t.libraryKeys(), this.t.subaccountNames()]);
    return { keys, subaccounts };
  }

  /** The names given to OKX sub-accounts on this console, by uid. */
  subaccountNames(): Promise<Record<string, string>> {
    return this.t.subaccountNames();
  }

  /**
   * A key renamed from its row: this console's label only, so no passkey and no holder. An
   * empty name takes the name away; the key then shows its note at OKX, else its fingerprint.
   */
  async renameLibraryKey(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const { keyId, holder } = payload;
    if (typeof keyId !== "string" || !/^[0-9a-f]{64}$/.test(keyId)) throw bad("not a key id");
    if (holder !== "signer" && holder !== "supervisor") throw bad("not a holder");
    await this.t.renameLibraryKey(keyId, holder, labelOf(payload.name), user);
  }

  /** A sub-account named on the key library page: this console's label only. */
  async nameSubaccount(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const { uid } = payload;
    if (typeof uid !== "string" || !/^[0-9]{1,32}$/.test(uid)) throw bad("not a sub-account uid");
    await this.t.nameSubaccount(uid, labelOf(payload.name), user);
  }

  /**
   * A human's passkey-signed add of one key to the library: one `key_requests` row, role
   * `library`, for the holder the body names, carrying only the envelope sealed to it in the
   * browser. The holder verifies the passkey, opens the envelope and asks the venue itself; the
   * name is this console's label for the key and goes nowhere else.
   */
  async addLibraryKey(user: string, payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const clean = assertion(payload.assertion);
    const name = labelOf(payload.name ?? "");
    const problems = libraryKeyProblems(payload.request);
    if (problems.length > 0) throw bad(`not a library key request: ${problems[0]}`);
    const r = payload.request as LibraryKeyRequest;
    if (r.body.action !== "add" || !("envelope" in r)) throw bad("only an add is taken here");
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

  /** A strategy put live, with its limits in force and its host's publish interval. */
  private async live(s: StrategyRow): Promise<LiveStrategy> {
    const facts = await this.factsOf(s);
    const running = facts !== null && runs(facts);
    const state = stateFrom(facts);
    const [risk, rows] = await Promise.all([this.t.riskFile(RISK), this.limitRows(s.id)]);
    const orders = rows.find((r) => r.limit === "max_orders_per_day");
    return {
      id: s.id,
      env: envOf(s.env),
      running,
      waiting: running ? null : stateText(state),
      limits:
        orders === undefined ? null : { maxOrdersPerDay: Number(orders.inForce ?? orders.cap) },
      publishSecs: publishSecsOf(risk?.text ?? null),
      version: s.approvedHash,
      held: state.state === "held",
    };
  }

  /**
   * What the run board is made of, read at one instant: the strategies put live, their accounts,
   * the engine's tightened states and the opens the signer accepted today (UTC, its own day).
   */
  async runBoard(now: Date = new Date()) {
    // Live strategies, and those the signer holds in an approval's hold: a version waiting for
    // review is listed under what needs the human, not as a row.
    const agents = (await this.t.strategies()).filter((s) => s.kind === "agent");
    const week = new Date(now.getTime() - RANGES["7d"].secs * 1000).toISOString();
    const day = midnight(now.getTime());
    const accounts = await this.t.accounts();
    // A host that published an account since `since` samples its equity at the same time, so a
    // read of the slow history without it is missing a sample, and is read again next time.
    const has = (since: string, sampled: (strategy: string) => boolean) =>
      accounts.every(
        (a) =>
          Date.parse(a.ts) < Date.parse(since) ||
          Date.parse(a.ts) > now.getTime() ||
          sampled(a.strategy),
      );
    const [strategies, tightened, ordersToday, opening, trend, names] = await Promise.all([
      Promise.all(agents.map((s) => this.live(s))).then((all) =>
        all.filter((l, i) => agents[i].enabled || l.held),
      ),
      this.t.tightened(),
      this.t.opensAcceptedOn(now.toISOString().slice(0, 10)),
      this.keep(
        `opening ${day}`,
        now,
        () => this.t.equityAt(day),
        (o) => has(day, (id) => id in o),
      ),
      this.keep(
        "trend",
        now,
        () => this.t.equitySince(week, RANGES["7d"].step),
        (points) => has(week, (id) => points.some((p) => p.strategy === id)),
      ),
      this.names(),
    ]);
    return {
      strategies: strategies.map((l) => ({ ...l, name: names[l.id]?.name ?? l.id })),
      accounts,
      tightened,
      ordersToday,
      opening,
      trend: trend.map((p) => ({ strategy: p.strategy, equity: p.equity })),
      now: now.toISOString(),
    };
  }

  /**
   * How one strategy's equity and trading state changed: its equity over the range, the first
   * sample since local midnight (both read at most once per `HISTORY_KEPT_MS`), and each
   * change of its trading state and of the row '*', with the pauses, resumes and closes the
   * supervisor carried out for a human (#72), newest first.
   */
  async runHistory(id: string, range: unknown, now: Date = new Date()) {
    const s = STRATEGY_ID.test(id) ? await this.strategy(id) : null;
    if (s === null) throw notFound(id);
    const r = isRange(range) ? range : "7d";
    const since = new Date(now.getTime() - RANGES[r].secs * 1000).toISOString();
    const day = midnight(now.getTime());
    const [points, opening, changes, requests] = await Promise.all([
      this.keep(
        `curve ${s.id} ${r}`,
        now,
        () => this.t.equitySince(since, RANGES[r].step, s.id),
        (points) => points.length >= 2,
      ),
      this.keep(
        `opening ${day} ${s.id}`,
        now,
        () => this.t.equityAt(day),
        (o) => s.id in o,
      ),
      this.t.stateChanges(s.id, STATE_HISTORY),
      this.t.requestChanges(s.id, STATE_HISTORY),
    ]);
    // The trading state's changes and the human's pauses, resumes and closes, in one list.
    const states = [...changes, ...requests]
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
      .slice(0, STATE_HISTORY);
    return { range: r, curve: curveOf(points), opening: opening[s.id] ?? null, states };
  }

  /** The latest orders of every strategy, or of one, for the run pages. */
  async recentOrders(strategy?: string): Promise<RecentOrder[]> {
    if (strategy !== undefined && !STRATEGY_ID.test(strategy)) throw notFound(strategy);
    return this.t.recentOrders(strategy === undefined ? 10 : 20, strategy);
  }

  async humanOrders(id: string): Promise<OrderView[]> {
    const s = STRATEGY_ID.test(id) ? await this.strategy(id) : null;
    if (s === null) throw notFound(id);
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
      );
    }
  }

  async submitBundle(agent: string, payload: unknown) {
    const bundle = object(payload) ? payload.bundle : undefined;
    const problems = bundleProblems(bundle);
    if (problems.length > 0) throw bad(`not a code bundle: ${problems[0]}`);
    const h = bundleHash(bundle as CodeBundle);
    if (!(await this.t.submitted("code_bundle", h, agent))) await this.room(agent);
    await this.t.insertContent("code_bundle", h, bundle as Json, agent);
    return { hash: h };
  }

  /**
   * Store a manifest version: a strategy's name, title, description and, when it runs on the
   * service, its code, submitted first. Where it trades and its keys are chosen when a human
   * enables it.
   */
  async submitManifest(agent: string, payload: unknown) {
    if (!object(payload)) throw bad("expected an object");
    const problems = manifestProblems(payload.manifest);
    if (problems.length > 0) throw bad(`not a manifest: ${problems[0]}`);
    const m = payload.manifest as Manifest;
    const all = await this.t.strategies();
    const existing = all.find((s) => s.id === m.id) ?? null;
    if (existing !== null && (existing.kind !== "agent" || existing.agent !== agent)) {
      throw forbidden(`strategy id ${m.id} is taken`);
    }
    if (
      existing === null &&
      all.filter((s) => s.agent === agent).length >= this.limits.maxStrategies
    ) {
      throw forbidden(
        `this agent has ${this.limits.maxStrategies} strategies, the most it may; ask a human to raise AGENT_MAX_STRATEGIES`,
      );
    }
    const h = manifestHash(m);
    if ((await this.t.manifest(h)) === null) await this.room(agent);
    if (isHosted(m) && !(await this.t.submitted("code_bundle", m.code?.hash ?? "", agent))) {
      throw bad("code: submit the code bundle first");
    }
    if (existing === null) {
      await this.t.createAgentStrategy(m.id, agent);
      const created = await this.strategy(m.id);
      if (created === null || created.agent !== agent)
        throw forbidden(`strategy id ${m.id} is taken`);
    }
    await this.t.insertManifest(h, m.id, m as unknown as Json, agent);
    return { hash: h };
  }

  /** Ask a human to look at a manifest; this enables nothing. */
  async requestEnable(agent: string, payload: unknown) {
    if (!object(payload)) throw bad("expected an object");
    const { strategy, manifest } = payload;
    if (
      typeof strategy !== "string" ||
      !STRATEGY_ID.test(strategy) ||
      typeof manifest !== "string"
    ) {
      throw bad("expected strategy and manifest");
    }
    const s = await this.owned(strategy, agent);
    const stored = await this.t.manifest(hash(manifest));
    if (stored === null || stored.strategy !== s.id) throw notFound(manifest);
    if (!current(stored.body)) throw bad("this manifest's format is retired; submit a new one");
    if (await this.rejectedManifest(manifest as string)) {
      throw forbidden("a human rejected this version; submit a new one to be reviewed");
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
  if (typeof raw !== "string") throw bad("a name is text");
  const name = raw.trim();
  if (name.length > 64) throw bad("a name is at most 64 characters");
  return name === "" ? null : name;
}
