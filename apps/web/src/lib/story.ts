// What became of an order or a strategy version, told the way the approval pages tell it (after
// Linear's issue page): where it stands now in a word, and its activity, who did what and when.
// Everything here is read from rows the console already has; nothing is stored for it.
import { ENV_LABEL, envOf, type Env } from "./env";
import { statusWord, type ReceiptStatus } from "./receipt-status";
import { holdLeft } from "./requests";
import { refusalText } from "./refusal";
import { lifecycleText, type Lifecycle } from "./lifecycle";

/** Who did something: the avatar beside an activity entry. */
export type Actor = "agent" | "human" | "signer" | "engine" | "strategy" | "venue";

export interface Activity {
  actor: Actor;
  who: string;
  what: string;
  /** When, as an ISO time; null when no row says. */
  at: string | null;
}

/** A state as its mark shows it: waiting for the human, moving, done well, or closed. */
export type Tone = "waiting" | "moving" | "done" | "closed";

// Orders ------------------------------------------------------------------------------------

export interface OrderReceipt {
  status: string;
  ts: string;
  detail: string | null;
  fill: { size: string; avg_price: string } | null;
}

export interface OrderFacts {
  body: Record<string, unknown>;
  submittedAt: string;
  rejected: { at: string; reason: string | null } | null;
  receipts: OrderReceipt[];
  undone: boolean;
  /** The human approved it; until the signer's first receipt nothing else says so. */
  approved: boolean;
  holdSecs: number;
}

export type OrderStage =
  | { kind: "waiting" }
  | { kind: "held"; left: number }
  | { kind: "sending" }
  | { kind: "done"; word: string; tone: Tone };

const fillWord = (f: OrderReceipt["fill"]) => (f === null ? "" : ` ${f.size} 张 @ ${f.avg_price}`);

/** Where an order stands now, by the signer's latest receipt and this console's clock. */
export function orderStage(o: OrderFacts, now: number): OrderStage {
  if (o.rejected !== null) return { kind: "done", word: "已拒绝", tone: "closed" };
  const last = o.receipts.at(-1);
  if (last === undefined) {
    const expires = Date.parse(String(o.body.expires_at));
    if (Number.isFinite(expires) && expires <= now) {
      return { kind: "done", word: "已过期", tone: "closed" };
    }
    // Approved, and the signer has not taken it up yet: it waits for the signer, not the human.
    return o.approved ? { kind: "sending" } : { kind: "waiting" };
  }
  switch (last.status as ReceiptStatus) {
    case "accepted": {
      if (o.undone) return { kind: "done", word: "已撤销", tone: "closed" };
      // A cancel needs no one's approval, so it has no hold: it goes to the venue at once.
      if (isCancel(o)) return { kind: "sending" };
      const left = holdLeft(last.ts, o.holdSecs, now);
      return left > 0 ? { kind: "held", left } : { kind: "sending" };
    }
    case "sent":
    case "working":
      return { kind: "done", word: "已下单", tone: "moving" };
    case "filled":
      return { kind: "done", word: `${statusWord("filled")}${fillWord(last.fill)}`, tone: "done" };
    case "rejected":
      return { kind: "done", word: refusalText(last.detail).text, tone: "closed" };
    default:
      // canceled, expired, voided: final, and named as everywhere else.
      return { kind: "done", word: statusWord(last.status), tone: "closed" };
  }
}

export function orderWord(s: OrderStage): string {
  if (s.kind === "waiting") return "等你批准";
  if (s.kind === "held") return "已批准，可撤销";
  if (s.kind === "sending") return "已批准，等签名机下单";
  return s.word;
}

export function orderTone(s: OrderStage): Tone {
  if (s.kind === "waiting") return "waiting";
  if (s.kind === "done") return s.tone;
  return "moving";
}

const isCancel = (o: OrderFacts) =>
  (o.body.action as { kind?: unknown } | undefined)?.kind === "cancel";

/** Who did what, by one of the signer's receipts on the order; null for one about no order. */
function receiptActivity(r: OrderReceipt, cancel: boolean): Omit<Activity, "at"> | null {
  switch (r.status as ReceiptStatus) {
    case "accepted":
      return cancel
        ? { actor: "signer", who: "签名机", what: "核验通过，撤单无需批准" }
        : { actor: "human", who: "你", what: "用通行密钥批准" };
    case "sent":
      return { actor: "signer", who: "签名机", what: "下单到 OKX" };
    case "working":
      return { actor: "venue", who: "OKX", what: `部分成交${fillWord(r.fill)}` };
    case "filled":
      return { actor: "venue", who: "OKX", what: `成交${fillWord(r.fill)}` };
    case "canceled":
      return { actor: "venue", who: "OKX", what: "撤单" };
    case "voided":
      return { actor: "signer", who: "签名机", what: "作废了这张单" };
    case "expired":
      return { actor: "signer", who: "签名机", what: "这张单已过期" };
    case "rejected":
      return { actor: "signer", who: "签名机", what: `拒绝了：${refusalText(r.detail).text}` };
    default:
      return null;
  }
}

/** The order's activity: the strategy's request, the human, the signer and the venue. */
export function orderActivity(o: OrderFacts, strategy: string): Activity[] {
  const list: Activity[] = [
    { actor: "strategy", who: strategy, what: "提交了这张单", at: o.submittedAt },
  ];
  for (const r of o.receipts) {
    const one = receiptActivity(r, isCancel(o));
    if (one !== null) list.push({ ...one, at: r.ts });
  }
  if (o.undone) list.push({ actor: "human", who: "你", what: "撤销了批准", at: null });
  if (o.rejected !== null)
    list.push({
      actor: "human",
      who: "你",
      what: o.rejected.reason === null ? "拒绝了这张单" : `拒绝了：${o.rejected.reason}`,
      at: o.rejected.at,
    });
  return list;
}

// Strategy versions -------------------------------------------------------------------------

export interface VersionFacts {
  hash: string;
  /** This version's number; null when the strategy does not list it. */
  version: number | null;
  overtakenBy: { hash: string; version: number } | null;
  replaces: { hash: string; version: number } | null;
  /** Who submitted each version, as a person names them. */
  agent: string;
  /** The strategy's versions in the order they were submitted, v1 first. */
  versions: {
    hash: string;
    submittedAt: string;
    approved: boolean;
    rejected?: { at: string; reason: string | null } | null;
  }[];
  strategy: {
    approvedManifest: string | null;
    enabled: boolean;
    running: boolean;
    env?: Env;
    state: Lifecycle;
    registration?: {
      action: "enable" | "disable";
      manifest: string;
      submittedAt: string;
      decision: { status: string; detail?: string; hold_ends?: string } | null;
      env: Env | null;
    } | null;
  };
  /** The two keys the human signed for it, by the names the key library gives them. */
  keyNames: { trade: string; read: string } | null;
  /** This page sent a passkey-signed enable of it the signer has not answered yet. */
  sent: boolean;
  /**
   * Who verifies the enable and holds it: the signing machine for a strategy, and for a data
   * source, which places no order, the supervisor. Left out, the signing machine.
   */
  holder?: Holder;
  /** A data source's read-only key, by the name the key library gives it; null without one. */
  readKeyName?: string | null;
}

export type Holder = "signer" | "supervisor";

/** Who holds an enable, as every page names them. */
export const HOLDER_NAME: Record<Holder, string> = { signer: "签名机", supervisor: "进程管理器" };

/** How an approval in its hold is undone: at the signer in Telegram, at the supervisor here. */
export const holdNote = (holder: Holder, secs: number): string =>
  holder === "signer"
    ? `批准后签名机先等 ${secs} 秒，这段时间可以在 Telegram 撤销。`
    : `批准后进程管理器先等 ${secs} 秒，这段时间可以在本页撤销。`;

export type VersionStage =
  | { kind: "waiting" }
  | { kind: "overtaken"; by: number }
  | { kind: "rejected" }
  | { kind: "signing" }
  | { kind: "held"; left: number }
  | { kind: "starting" }
  | { kind: "restarting"; word: string }
  | { kind: "live" }
  | { kind: "refused"; reason: string }
  | { kind: "off" };

/** The latest registration, when it enables this version. */
function enableOf(v: VersionFacts) {
  const r = v.strategy.registration;
  return r?.action === "enable" && r.manifest === v.hash ? r : null;
}

export function versionStage(v: VersionFacts, now: number): VersionStage {
  const s = v.strategy;
  const own = v.versions.find((x) => x.hash === v.hash);
  if (own?.rejected) return { kind: "rejected" };
  const live = s.enabled && s.approvedManifest === v.hash;
  const enable = enableOf(v);
  const decided = enable?.decision ?? null;
  if (decided?.status === "refused") return { kind: "refused", reason: decided.detail ?? "" };
  if (decided?.status === "undone") return { kind: "off" };
  if (decided?.status === "held") {
    const left =
      decided.hold_ends === undefined
        ? 0
        : Math.max(0, Math.ceil((Date.parse(decided.hold_ends) - now) / 1000));
    if (left > 0) return { kind: "held", left };
    // The supervisor's hold is this console's estimate: once it runs out, the enable waits for
    // the supervisor's own word.
    return v.holder === "supervisor" ? { kind: "signing" } : runStage(live, s.state);
  }
  if (decided?.status === "applied") return runStage(live, s.state);
  if (live && s.state.state === "running") return { kind: "live" };
  if (enable !== null || v.sent) return { kind: "signing" };
  if (v.overtakenBy !== null) return { kind: "overtaken", by: v.overtakenBy.version };
  if (s.approvedManifest === v.hash) return { kind: "off" };
  return { kind: "waiting" };
}

/**
 * A released version by what its strategy's lifecycle stored (contracts/strategy_lifecycle.json):
 * starting until the supervisor has taken this version up, then as the lifecycle says.
 */
function runStage(live: boolean, l: Lifecycle): VersionStage {
  if (!live) return { kind: "starting" };
  switch (l.state) {
    case "running":
      return { kind: "live" };
    case "restarting":
      return { kind: "restarting", word: lifecycleText(l) };
    case "stopping":
    case "off":
      return { kind: "off" };
    default:
      return { kind: "starting" };
  }
}

export function versionWord(s: VersionStage, holder: Holder = "signer"): string {
  switch (s.kind) {
    case "waiting":
      return "等你审核";
    case "overtaken":
      return `已被 v${s.by} 取代`;
    case "rejected":
      return "已拒绝";
    case "signing":
      return `已批准，等${HOLDER_NAME[holder]}`;
    case "held":
      return "已批准，可撤销";
    case "starting":
      return "启动中";
    case "restarting":
      return s.word;
    case "live":
      return "已上线";
    case "refused":
      return `${HOLDER_NAME[holder]}拒绝`;
    case "off":
      return "已下线";
  }
}

export function versionTone(s: VersionStage): Tone {
  if (s.kind === "waiting") return "waiting";
  if (s.kind === "live") return "done";
  if (s.kind === "signing" || s.kind === "held" || s.kind === "starting" || s.kind === "restarting")
    return "moving";
  return "closed";
}

/** Whether the human may still act on it: enable or reject. */
export const versionOpen = (s: VersionStage) => s.kind === "waiting";

const v = (n: number | null) => (n === null ? "这个版本" : `v${n}`);

/** What the page's bottom bar says of a version on its way, by who holds its enable. */
export function versionBarLine(s: VersionStage, holder: Holder = "signer"): string | null {
  const who = HOLDER_NAME[holder];
  switch (s.kind) {
    case "signing":
      return `已批准，等${who}`;
    case "held":
      return holder === "signer"
        ? `已批准，${s.left} 秒后放行，可在 Telegram 撤销`
        : `已批准，${s.left} 秒后放行`;
    case "starting":
      return `${who}已放行，引擎正在启动`;
    case "restarting":
      return `${who}已放行，${s.word}`;
    case "refused":
      return `${who}拒绝了：${s.reason}`;
    default:
      return null;
  }
}

/**
 * The version's activity: the agent's submissions around it (the one it replaces, its own, and
 * the one that closed it), the human's approval or rejection, the signer and the engine.
 */
export function versionActivity(f: VersionFacts, now: number): Activity[] {
  const list: Activity[] = [];
  const at = (hash: string) => f.versions.find((x) => x.hash === hash) ?? null;
  const n = f.version;
  if (f.replaces !== null) {
    const before = at(f.replaces.hash);
    list.push({
      actor: "agent",
      who: f.agent,
      what: `提交了 v${f.replaces.version}`,
      at: before?.submittedAt ?? null,
    });
  }
  // A version replaced while it waited was closed by this one; one that ran or was refused was
  // not waiting.
  const before = f.replaces === null ? null : at(f.replaces.hash);
  const closed =
    before !== null && !before.approved && !before.rejected && f.replaces !== null
      ? `，v${f.replaces.version} 自动关闭`
      : "";
  list.push({
    actor: "agent",
    who: f.agent,
    what: `提交了 ${v(n)}${closed}`,
    at: at(f.hash)?.submittedAt ?? null,
  });
  if (f.overtakenBy !== null) {
    list.push({
      actor: "agent",
      who: f.agent,
      what: `提交了 v${f.overtakenBy.version}，${v(n)} 自动关闭`,
      at: at(f.overtakenBy.hash)?.submittedAt ?? null,
    });
  }
  const enable = enableOf(f);
  if (enable !== null) {
    const holder = f.holder ?? "signer";
    const who = HOLDER_NAME[holder];
    // The supervisor is the engine's: its avatar is the engine's.
    const actor: Actor = holder === "signer" ? "signer" : "engine";
    const where = ENV_LABEL[enable.env ?? envOf(f.strategy.env)];
    const keys =
      f.keyNames !== null
        ? `，密钥 ${f.keyNames.trade} 和 ${f.keyNames.read}`
        : f.readKeyName != null
          ? `，只读密钥 ${f.readKeyName}`
          : "";
    list.push({
      actor: "human",
      who: "你",
      what: `用通行密钥批准，${where}${keys}`,
      at: enable.submittedAt,
    });
    const d = enable.decision;
    if (d?.status === "held") {
      const left =
        d.hold_ends === undefined
          ? 0
          : Math.max(0, Math.ceil((Date.parse(d.hold_ends) - now) / 1000));
      list.push({
        actor,
        who,
        what: left > 0 ? `${left} 秒后放行` : "放行",
        at: enable.submittedAt,
      });
    } else if (d?.status === "applied") {
      list.push({ actor, who, what: "放行", at: enable.submittedAt });
    } else if (d?.status === "undone") {
      list.push({
        actor: "human",
        who: "你",
        what: holder === "signer" ? "在 Telegram 撤销了批准" : "撤销了批准",
        at: null,
      });
    } else if (d?.status === "refused") {
      list.push({ actor, who, what: `拒绝了：${d.detail ?? ""}`, at: null });
    }
    const s = f.strategy;
    if (s.enabled && s.approvedManifest === f.hash && s.state.state === "running") {
      list.push({ actor: "engine", who: "引擎", what: "启动了它", at: null });
    }
  }
  const own = at(f.hash);
  if (own?.rejected) {
    const why = own.rejected.reason;
    list.push({
      actor: "human",
      who: "你",
      what: why === null ? "拒绝了" : `拒绝了：${why}`,
      at: own.rejected.at,
    });
  }
  return list;
}
