// What the console does with the databases, for a signed-in human and for an agent it has
// authenticated: the checks the engine's control API made before (decision D12 of epic #40),
// over the rows of `tables.ts`. Nothing here approves, puts live or enters a key: the
// supervisor and the signing machine verify every passkey over every row themselves, and a
// remote strategy's host judges every order request with its own gate.
import { createHash } from "node:crypto";
import canonicalize from "canonicalize";
import { bodyHash } from "@sunshine/signer/codec";
import {
  bundleHash,
  bundleProblems,
  closeRequestProblems,
  libraryKeyProblems,
  limitChangeProblems,
  manifestHash,
  manifestProblems,
  orderRequestProblems,
  pauseRequestProblems,
  readSlots,
  registrationV2Problems,
  resumeProblems,
  tradeSlots,
  bindingManifestProblem,
  keyBindingProblems,
  type CodeBundle,
  type KeyBindingBody,
  type LibraryKeyRequest,
  type Manifest,
  type RegistrationV2Body,
  type ResumeBody,
} from "@sunshine/signer/contracts";
import { errors, validator } from "@sunshine/signer/schema";
import { envOf } from "../env.ts";
import type { Json } from "../json.ts";
import type { LibraryKey } from "../library.ts";
import { positionChange, type ApprovalContext } from "../approval-context.ts";
import { compareDecimal, TUNABLE, type LimitChangeBody, type LimitsPage } from "../limits.ts";
import { heldContracts, publishSecsOf, receiptStatus, type LiveStrategy } from "../run-board.ts";
import { curveOf, isRange, midnight, RANGES } from "../run-history.ts";
import {
  deriveState,
  stateText,
  readKeyInUse,
  runs,
  tradeKeyInUse,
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
const RISK_FILE = /^risk(\.[a-z0-9_-]{1,48})?\.yaml$/;
const ASSERTION_FIELDS = [
  "credentialId",
  "authenticatorData",
  "clientDataJson",
  "signature",
] as const;
const MAX_FIELD = 4096;
const MAX_REASON = 500;
const MAX_SETTINGS_BYTES = 64 * 1024;
const RECIPIENT = { trade: "signer", read: "supervisor" } as const;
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

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const jcsHash = (value: unknown) => sha256(canonicalize(value) ?? "");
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

/** The contract's rule for `previous`: no two versions replace the same one. */
export function previousProblem(m: Manifest, lastApproved: string | null): string | null {
  if (manifestHash(m) === lastApproved) return null;
  if (m.previous === lastApproved) return null;
  return lastApproved === null
    ? "names a previous manifest, but none was approved for this strategy"
    : "does not replace the manifest last approved";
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

export function settingsProblems(settings: unknown): string[] {
  if (!object(settings)) return ["settings: not an object"];
  const size = Buffer.byteLength(canonicalize(settings) ?? "", "utf8");
  return size > MAX_SETTINGS_BYTES
    ? [`settings: ${size} bytes, more than ${MAX_SETTINGS_BYTES}`]
    : [];
}

/** A strategy as the console lists it; a retired version 1 row is never shown as running. */
export function strategyJson(
  s: StrategyRow,
  state: StrategyState,
  running = false,
): { [key: string]: Json } {
  if (s.kind === "agent") {
    return {
      id: s.id,
      kind: s.kind,
      agent: s.agent,
      subaccount: s.subaccount,
      approvedManifest: s.approvedHash,
      itemPublicKey: s.itemPublicKey,
      enabled: s.enabled,
      // The environment its last enable chose; one enabled before the choice ran on demo.
      env: envOf(s.env),
      // As the supervisor decides it, from the same facts (contracts/strategy_states.json `runs`).
      running,
      state: { ...state },
    };
  }
  return {
    id: s.id,
    kind: s.kind,
    subaccount: s.subaccount,
    config: s.config,
    enabled: false,
    running: false,
  };
}

/** A retired version 1 row is listed apart and never runs. */
function stateFrom(facts: StateFacts | null): StrategyState {
  return facts === null ? { state: "taken_off", slots: [] } : deriveState(facts);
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
      status: receiptStatus(r.status, r.detail),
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

  private async detail(s: StrategyRow, agent: string | null) {
    const manifest = await this.approvedManifest(s);
    const keys = await this.t.readKeys(s.id);
    const bindings = await this.t.readBindings(s.id);
    const v2 = Object.keys(keys).map((kind) => kind.replace(/^okx_read:/, ""));
    const slots: Record<string, string | boolean | null> = {};
    for (const slot of manifest === null ? [] : readSlots(manifest)) {
      const held = keys[`okx_read:${slot}`] ?? null;
      // A fingerprint is for the human; an agent only learns whether a slot waits.
      slots[slot] =
        agent === null ? held : readKeyInUse({ readKeys: v2, readBindings: bindings }, slot);
    }
    const stored = await this.t.manifestsOf(s.id);
    const refused = await this.rejectedManifests(stored.map((m) => m.hash));
    const versions = stored.map((m) => {
      const body = m.body as unknown as Manifest;
      return {
        hash: m.hash,
        mode: body.mode,
        previous: body.previous,
        submittedBy: m.submittedBy,
        submittedAt: m.submittedAt,
        approved: m.hash === s.approvedHash,
        rejected: rejected(refused.get(m.hash)),
      };
    });
    const facts = await this.factsOf(s);
    const state = stateFrom(facts);
    const trade = manifest === null ? [] : tradeSlots(manifest);
    const receipts = trade.length === 0 ? [] : await this.t.keyReceipts(s.id);
    const account = (await this.t.accounts()).find((a) => a.strategy === s.id);
    return {
      ...strategyJson(s, state, facts !== null && runs(facts)),
      state,
      versions,
      // What its host last reported holding: a strategy is taken off only once it holds none.
      holds: heldContracts(account?.positions ?? []) > 0,
      readKeys: slots,
      tradeKeys: trade.filter((slot) => tradeKeyInUse(receipts, slot)),
      // For the human's key page only; an agent learns whether a slot waits.
      ...(agent === null ? { readKeyRefusals: await this.t.readKeyRefusals(s.id) } : {}),
    };
  }

  private async listed(rows: StrategyRow[]) {
    return Promise.all(
      rows.map(async (s) => {
        const facts = await this.factsOf(s);
        return strategyJson(s, stateFrom(facts), facts !== null && runs(facts));
      }),
    );
  }

  /** The facts of a strategy's state: the strategy list, its requests, registration and keys;
   * null for a retired version 1 row. */
  private async factsOf(s: StrategyRow): Promise<StateFacts | null> {
    if (s.kind !== "agent") return null;
    const manifest = await this.approvedManifest(s);
    const slots = manifest === null ? [] : readSlots(manifest);
    const trade = manifest === null ? [] : tradeSlots(manifest);
    const keys = await this.t.readKeys(s.id);
    const previous = new Map(
      (await this.t.manifestsOf(s.id)).map((m) => [
        m.hash,
        (m.body as { previous?: Json }).previous,
      ]),
    );
    const refused = await this.rejectedManifests([...previous.keys()]);
    // A version the human rejected is asked no longer (contracts/strategy_states.json `requests`).
    const requests = (await this.t.enableRequests())
      .filter((r) => r.strategy === s.id && previous.has(r.manifest) && !refused.has(r.manifest))
      .map((r) => ({
        manifest: r.manifest,
        previous: (previous.get(r.manifest) ?? null) as string | null,
        requestedAt: r.requestedAt,
      }));
    return {
      enabled: s.enabled,
      approved: s.approvedHash,
      requests,
      registration: registrationFact(await this.t.latestRegistration(s.id)),
      approval: decisionFact(
        s.approvedRegistration === null ? null : await this.t.decisionOn(s.approvedRegistration),
      ),
      readSlots: slots,
      readKeys: slots.filter((slot) => keys[`okx_read:${slot}`] !== undefined),
      readBindings: slots.length === 0 ? {} : await this.t.readBindings(s.id),
      tradeSlots: trade,
      tradeReceipts: trade.length === 0 ? [] : await this.t.keyReceipts(s.id),
    };
  }

  // The human's console --------------------------------------------------------------------

  async listStrategies() {
    return this.listed(await this.t.strategies());
  }

  async humanStrategy(id: string) {
    const s = STRATEGY_ID.test(id) ? await this.strategy(id) : null;
    return s === null ? null : this.detail(s, null);
  }

  async humanManifest(h: string): Promise<StoredManifest | null> {
    return HASH.test(h) ? this.t.manifest(h) : null;
  }

  async humanContent(kind: "code_bundle" | "settings", h: string): Promise<Json | null> {
    return HASH.test(h) ? this.t.content(kind, h) : null;
  }

  /** The risk file a manifest names, as the supervisor wrote it from the release. */
  async riskFile(name: string) {
    return RISK_FILE.test(name) ? this.t.riskFile(name) : null;
  }

  /** The requests waiting for the human: none for a version the human rejected. */
  async enableRequests() {
    const approved = new Map(
      (await this.t.strategies()).filter((s) => s.enabled).map((s) => [s.id, s.approvedHash]),
    );
    const requests = await this.t.enableRequests();
    const refused = await this.rejectedManifests([...new Set(requests.map((r) => r.manifest))]);
    return requests
      .filter((r) => !refused.has(r.manifest))
      .map((r) => ({ ...r, live: approved.get(r.strategy) === r.manifest }));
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
      (r) => r.strategy === s.id && r.manifest === h && !r.live,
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

  /** A human's decision to put a strategy live or take it off; both machines check it again. */
  async register(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const registration = payload.registration;
    const clean = assertion(payload.assertion);
    const body = object(registration) ? registration.body : undefined;
    if (!object(body) || body.version !== 2) {
      throw bad("version 1 is retired: a strategy is put live by its manifest");
    }
    const problems = registrationV2Problems(registration);
    if (problems.length > 0) throw bad(`not a registration: ${problems[0]}`);
    const r = registration as { id: string; body: RegistrationV2Body };
    const s = await this.strategy(r.body.strategy);
    if (s === null || s.kind !== "agent") throw notFound(r.body.strategy);
    if (r.body.action === "enable") {
      if (r.body.item_public_key !== s.itemPublicKey) {
        throw bad("item key does not match the strategy's");
      }
      const h = manifestHash(r.body.manifest);
      if (await this.rejectedManifest(h)) throw forbidden("a human rejected this version");
      const stored = await this.t.manifest(h);
      if (
        stored === null ||
        stored.strategy !== s.id ||
        canonicalize(stored.body) !== canonicalize(r.body.manifest)
      ) {
        throw bad("manifest is not the one stored");
      }
      const reason = previousProblem(r.body.manifest, s.approvedHash);
      if (reason !== null) throw bad(`previous: ${reason}`);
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
   * A human's passkey-signed close request for a live strategy, stored for the signer and the
   * supervisor, which each verify the passkey and hold it. The console never writes
   * strategy_pause or strategy_close_requests.
   */
  async closeRequest(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const clean = assertion(payload.assertion);
    const problems = closeRequestProblems(payload.request);
    if (problems.length > 0) throw bad(`not a close request: ${problems[0]}`);
    const r = payload.request as { id: string; body: { strategy: string } };
    await this.liveStrategy(r.body.strategy);
    await this.t.insertCloseRequest(r.id, r.body.strategy, r.body as unknown as Json, clean);
  }

  /** A human's passkey-signed pause or resume of a live strategy's new positions. */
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

  // Tunables (#72) ------------------------------------------------------------------------------

  /**
   * One strategy's tunable limits as its parameters page shows them: the cap from the approved
   * manifest, and the value in force and who set it as the signer reports them for that version
   * (limits_in_force). Nothing here works out a value in force: until the signer reports one for
   * the live version, it is null.
   */
  async tunables(strategy: string, now: Date = new Date()): Promise<LimitsPage> {
    const s = await this.strategy(strategy);
    if (s === null || s.kind !== "agent") throw notFound(strategy);
    const manifest = await this.approvedManifest(s);
    const hash = manifest === null ? null : manifestHash(manifest);
    const [reported, changes] = await Promise.all([
      this.t.limitsInForce(strategy),
      this.t.latestLimitChanges(strategy, 6),
    ]);
    const rows =
      manifest === null
        ? []
        : TUNABLE.map((limit) => {
            const r = s.enabled
              ? reported.find((x) => x.limit === limit && x.manifest === hash)
              : undefined;
            return {
              limit,
              cap: String(manifest.limits[limit]),
              inForce: r?.inForce ?? null,
              setBy: r?.setBy ?? null,
              setAt: r?.setAt ?? null,
            };
          });
    return {
      strategy,
      manifest: s.enabled ? hash : null,
      rows,
      changes,
      holdSecs: approvalHoldSecs(),
      now: now.toISOString(),
    };
  }

  /**
   * A human's change to one tunable limit of a live strategy, stored for the signer, which
   * decides. A lowering of the value in force the signer reports is stored unsigned and applies
   * there at once; anything else needs the passkey, and the signer verifies and holds it. The
   * console refuses here only what the signer would refuse anyway, so the human hears it now.
   */
  async limitChange(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const problems = limitChangeProblems(payload.request);
    if (problems.length > 0) throw bad(`not a limit change: ${problems[0]}`);
    const r = payload.request as { id: string; body: LimitChangeBody };
    const b = r.body;
    await this.liveStrategy(b.strategy);
    const s = (await this.strategy(b.strategy)) as StrategyRow;
    const manifest = await this.approvedManifest(s);
    if (manifest === null || manifestHash(manifest) !== b.manifest) {
      throw bad("a limit change is for the version approved");
    }
    const cap = String(manifest.limits[b.limit]);
    if (compareDecimal(b.value, cap) > 0) throw bad(`${b.limit} is over the approved ${cap}`);
    let signed: Assertion | null = null;
    if (payload.assertion === undefined || payload.assertion === null) {
      const reported = (await this.t.limitsInForce(b.strategy)).find(
        (x) => x.limit === b.limit && x.manifest === b.manifest,
      );
      const inForce = reported?.inForce ?? null;
      if (inForce !== null && compareDecimal(b.value, inForce) === 0) {
        throw bad(`${b.limit} is ${inForce} in force already`);
      }
      if (inForce === null || compareDecimal(b.value, inForce) > 0) {
        throw bad(`a raise needs the passkey: ${b.limit} is ${inForce ?? "not reported"} in force`);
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

  /** Every library key its holders reported on, and the sub-account names manifests give. */
  async library(): Promise<{ keys: LibraryKey[]; accounts: Record<string, string> }> {
    const [keys, accounts] = await Promise.all([this.t.libraryKeys(), this.t.accountNames()]);
    return { keys, accounts };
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
    const name = typeof payload.name === "string" ? payload.name.trim() : "";
    if (name === "" || name.length > 64) throw bad("a key is named in 1 to 64 characters");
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

  /**
   * A human's passkey-signed binding of a manifest's slots to library keys, delivered as a key
   * request version 2 is: one `key_requests` row per slot, to the holder the slot's permission
   * names, with no envelope. The manifest is the approved one, or the one the strategy's latest
   * enable puts live while that waits in its hold; each holder checks everything again.
   */
  async bindKeys(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const clean = assertion(payload.assertion);
    const problems = keyBindingProblems(payload.request);
    if (problems.length > 0) throw bad(`not a key binding: ${problems[0]}`);
    const r = payload.request as { id: string; body: KeyBindingBody };
    const s = await this.strategy(r.body.strategy);
    if (s === null || s.kind !== "agent") throw notFound(r.body.strategy);
    const manifest = await this.bindableManifest(s, r.body.manifest);
    if (manifest === null) throw bad("keys are bound only for the manifest approved");
    const problem = bindingManifestProblem(r.body, manifest);
    if (problem !== null) throw bad(problem);
    const permission = Object.fromEntries(manifest.keys.map((k) => [k.slot, k.permission]));
    for (const slot of Object.keys(r.body.keys)) {
      await this.t.insertKeyRequest(
        r.id,
        slot,
        RECIPIENT[permission[slot]],
        r.body as unknown as Json,
        null,
        clean,
      );
    }
  }

  private async bindableManifest(s: StrategyRow, hash: string): Promise<Manifest | null> {
    const approved = await this.approvedManifest(s);
    if (approved !== null && manifestHash(approved) === hash) return approved;
    const latest = (await this.t.latestRegistration(s.id))?.body as
      | { action?: string; manifest?: Manifest }
      | undefined;
    if (latest?.action !== "enable" || latest.manifest === undefined) return null;
    return manifestHash(latest.manifest) === hash ? latest.manifest : null;
  }

  /** One row per slot, addressed to the recipient the slot's permission names. */
  async submitKeys(payload: unknown): Promise<void> {
    if (!object(payload)) throw bad("expected an object");
    const request = payload.request;
    const clean = assertion(payload.assertion);
    const body = object(request) ? request.body : undefined;
    if (!object(body) || body.version !== 2) {
      throw bad("version 1 is retired: a key fills a slot of a manifest");
    }
    const problems = keyRequestProblems(request);
    if (problems.length > 0) throw bad(problems[0]);
    const r = request as KeyRequest;
    const s = await this.strategy(r.body.strategy);
    if (s === null || s.kind !== "agent") throw notFound(r.body.strategy);
    const manifest = await this.approvedManifest(s);
    if (manifest === null || manifestHash(manifest) !== r.body.manifest) {
      throw bad("keys are entered only for the manifest approved");
    }
    if (r.body.subaccount !== manifest.subaccount) throw bad("subaccount is not the manifest's");
    const permission = Object.fromEntries(manifest.keys.map((k) => [k.slot, k.permission]));
    for (const [slot, envelope] of Object.entries(r.envelopes)) {
      if (!(slot in permission)) throw bad(`slot ${slot} is not in the manifest`);
      if (jcsHash(envelope) !== r.body.envelopes[slot]) {
        throw bad(`${slot} envelope does not match its hash`);
      }
      if (envelope.recipient !== RECIPIENT[permission[slot]]) {
        throw bad(`${slot} envelope is addressed to the wrong recipient`);
      }
    }
    for (const [slot, envelope] of Object.entries(r.envelopes)) {
      await this.t.insertKeyRequest(
        r.id,
        slot,
        envelope.recipient as string,
        r.body as unknown as Json,
        envelope as Json,
        clean,
      );
    }
  }

  // The run board ---------------------------------------------------------------------------

  /**
   * A strategy put live, with its approved version's limits (as in force at the signer) and its
   * host's publish interval.
   */
  private async live(s: StrategyRow): Promise<LiveStrategy> {
    const facts = await this.factsOf(s);
    const running = facts !== null && runs(facts);
    const state = stateFrom(facts);
    const manifest = await this.approvedManifest(s);
    const risk = manifest === null ? null : await this.t.riskFile(manifest.risk.name);
    // A limit a human lowered (#72) counts against the value in force the signer reports for
    // this version; until it reports one, against the manifest's own value.
    const hash = manifest === null ? null : manifestHash(manifest);
    const reported = hash === null ? [] : await this.t.limitsInForce(s.id);
    const inForce = (limit: string) =>
      reported.find((r) => r.limit === limit && r.manifest === hash)?.inForce ?? null;
    return {
      id: s.id,
      env: envOf(s.env),
      running,
      waiting: running ? null : stateText(state),
      waitingForKeys: !running && state.state === "waiting_for_keys",
      readKeys: {
        slots: facts?.readSlots.length ?? 0,
        inUse: facts?.readSlots.filter((slot) => readKeyInUse(facts, slot)).length ?? 0,
      },
      limits:
        manifest === null
          ? null
          : {
              maxOrdersPerDay: Number(
                inForce("max_orders_per_day") ?? manifest.limits.max_orders_per_day,
              ),
              maxOpenContracts: inForce("max_open_contracts") ?? manifest.limits.max_open_contracts,
            },
      publishSecs: publishSecsOf(risk?.text ?? null),
      version: hash,
      asked: state.state === "enable_requested" || state.state === "held",
    };
  }

  /**
   * What the run board is made of, read at one instant: the strategies put live, their accounts,
   * the engine's tightened states and the opens the signer accepted today (UTC, its own day).
   */
  async runBoard(now: Date = new Date()) {
    // Live strategies, and those a human is asked to put live: the board says what each waits
    // for (#72 common, "no data yet").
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
    const [strategies, tightened, ordersToday, opening, trend] = await Promise.all([
      Promise.all(agents.map((s) => this.live(s))).then((all) =>
        all.filter((l, i) => agents[i].enabled || l.asked),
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
    ]);
    return {
      strategies,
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
    return this.detail(await this.owned(id, agent), agent);
  }

  async agentManifest(agent: string, h: unknown): Promise<StoredManifest> {
    const stored = await this.t.manifest(hash(h));
    if (stored === null) throw notFound(String(h));
    await this.owned(stored.strategy, agent);
    return stored;
  }

  async agentContent(agent: string, kind: "code_bundle" | "settings", h: unknown) {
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

  /** Store a manifest version; with hosted settings, store those too. */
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
    if (existing !== null && m.subaccount !== existing.subaccount) {
      throw bad(`${m.id} trades in ${existing.subaccount}; a new subaccount is a new strategy`);
    }
    // A retired `rule` row can never run again, so it holds no subaccount. Not named: it may
    // be another agent's.
    if (all.some((s) => s.id !== m.id && s.kind !== "rule" && s.subaccount === m.subaccount)) {
      throw bad(`subaccount ${m.subaccount} is another strategy's`);
    }
    // The uid as well: every key check compares it, whatever the name. Only a manifest names
    // one, so a `rule` row holds none.
    const uids = await this.t.subaccountUids();
    const own = uids.find((u) => u.strategy === m.id && u.uid !== m.subaccount_uid);
    if (own !== undefined) {
      throw bad(`${m.id} trades in subaccount uid ${own.uid}; a new subaccount is a new strategy`);
    }
    const kinds = new Map(all.map((s) => [s.id, s.kind]));
    if (
      uids.some(
        (u) =>
          u.strategy !== m.id && kinds.get(u.strategy) !== "rule" && u.uid === m.subaccount_uid,
      )
    ) {
      throw bad(`subaccount uid ${m.subaccount_uid} is another strategy's`);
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
    const reason = previousProblem(m, existing?.approvedHash ?? null);
    if (reason !== null) throw bad(`previous: ${reason}`);
    const risk = await this.riskProblem(m.risk);
    if (risk !== null) throw bad(risk);
    const settings = payload.settings;
    if (m.mode === "hosted") {
      if (!(await this.t.submitted("code_bundle", m.code?.hash ?? "", agent))) {
        throw bad("code: submit the code bundle first");
      }
      const settingsHash = m.settings_hash ?? "";
      if (settings !== undefined && settings !== null) {
        const wrong = settingsProblems(settings);
        if (wrong.length > 0) throw bad(wrong[0]);
        if (bodyHash(settings as never) !== settingsHash) {
          throw bad("settings: do not hash to settings_hash");
        }
        await this.t.insertContent("settings", settingsHash, settings as Json, agent);
      } else if (!(await this.t.submitted("settings", settingsHash, agent))) {
        throw bad("settings: send the settings with the manifest");
      }
    } else if (settings !== undefined && settings !== null) {
      throw bad("settings: a remote strategy has none");
    }
    if (existing === null) {
      await this.t.createAgentStrategy(m.id, m.subaccount, agent);
      const created = await this.strategy(m.id);
      if (created === null || created.agent !== agent)
        throw forbidden(`strategy id ${m.id} is taken`);
    }
    await this.t.insertManifest(h, m.id, m as unknown as Json, agent);
    return { hash: h };
  }

  /** Why the manifest's risk file is not the one in the release, or null. */
  private async riskProblem(risk: { name: string; hash: string }): Promise<string | null> {
    if (!RISK_FILE.test(risk.name)) return `risk file ${risk.name} is not a risk file name`;
    const found = await this.t.riskFile(risk.name);
    if (found === null) return `risk file ${risk.name} is not in the release`;
    if (found.hash !== risk.hash || sha256(found.text) !== risk.hash) {
      return `risk file ${risk.name} in the release has another hash`;
    }
    return null;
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
    if (await this.rejectedManifest(manifest as string)) {
      throw forbidden("a human rejected this version; submit a new one to be reviewed");
    }
    const reason = previousProblem(stored.body as unknown as Manifest, s.approvedHash);
    if (reason !== null) throw bad(`previous: ${reason}`);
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
    const r = request as { strategy: string; request_id: string; slot?: string };
    const s = await this.owned(r.strategy, agent);
    const manifest = await this.approvedManifest(s);
    if (!s.enabled || manifest === null) {
      throw forbidden(`${s.id} is not live: a human has not approved it`);
    }
    if (manifest.mode !== "remote") {
      throw forbidden(`${s.id} is hosted: its code sends its own orders`);
    }
    if (r.slot !== undefined && !tradeSlots(manifest).includes(r.slot)) {
      throw bad(`slot ${r.slot} is not a trade slot of the approved manifest`);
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

interface KeyRequest {
  id: string;
  body: {
    version: 2;
    strategy: string;
    manifest: string;
    subaccount: string;
    envelopes: Record<string, string>;
  };
  envelopes: Record<string, { recipient?: unknown; [key: string]: unknown }>;
}

const isKeyRequest = validator<KeyRequest>("key_request.v2");

/** Empty when the key request is well formed, its id hashes its body, and the envelopes are
 * the ones the body names. Opening an envelope is for its recipient only. */
function keyRequestProblems(request: unknown): string[] {
  if (!isKeyRequest(request)) return [`not a key request: ${errors(isKeyRequest)}`];
  if (jcsHash(request.body) !== request.id) return ["id does not match the body"];
  const named = Object.keys(request.body.envelopes).sort().join(",");
  if (Object.keys(request.envelopes).sort().join(",") !== named) {
    return ["envelopes do not match the body"];
  }
  return [];
}
