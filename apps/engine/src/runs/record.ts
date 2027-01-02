// What is kept of one call into a strategy: why it came, what the platform read for it, what it did
// and how it ended. Only what the strategy asked and was answered is kept, never how the platform
// asked the exchange: no header, signature or key is ever in it.
import type { RunRead, RunRecord, RunStep } from "@sunshine/shared/records";
import { refreshes, type Manifest } from "@sunshine/strategy/package";
import type { Action } from "../store/things.ts";
import { iso } from "../util.ts";

/** Steps kept of one call, reads of one tool in a row, and characters of what is asked and answered. */
const MOST_STEPS = 40;
const MOST_READS = 20;
/** Reads kept of one call in all: a run stays within some 80 KB, what one page of them or one opened
 * reads quickly. */
const MOST_READS_IN_ALL = 100;
const ASKED = 300;
const ANSWER = 600;
const WORDS = 500;
/** Characters of answers kept of one call in all: past them an answer is only counted. */
export const ANSWERS = 20_000;
const START = "start";
const ENDED = "orderEnded";
const RESULT: Record<string, string> = {
  filled: "成交了",
  unfilled: "没有成交",
  rejected: "被交易所拒绝",
  void: "没有发出",
};

const json = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? "undefined";
  } catch {
    return String(v);
  }
};
const cut = (text: string, most: number): string =>
  text.length > most ? `${text.slice(0, most)}…` : text;
/** A value of a field as a short word: a text or a number; what is larger is not a word. */
const word = (v: unknown): string | null =>
  typeof v === "string"
    ? cut(v, 60)
    : typeof v === "number" || typeof v === "boolean"
      ? String(v)
      : null;

/** What a call is called, and why it came. */
export function whyOf(m: Manifest, action: Action, timed: boolean): [title: string, why: string] {
  const a = m.actions[action.type];
  const named = a?.title ?? a?.label ?? action.type;
  if (timed) return [named, "时间表到点"];
  if (action.type === START) return ["启动", "策略启动"];
  if (action.type === ENDED) {
    const order = action.order as { id?: string; result?: string } | undefined;
    const result = RESULT[order?.result ?? ""] ?? "结束了";
    return [`订单 #${order?.id ?? ""} 结束`, `订单 #${order?.id ?? ""} ${result}`];
  }
  if (action.type === "set") return ["参数改了", "你改了参数"];
  if (typeof action.from === "string") return [named, `${action.from} 让它 ${named}`];
  if (refreshes(m).includes(action.type) && !a?.label) return [named, "你按了 刷新"];
  return [named, `你按了 ${named}`];
}

export class Recording {
  readonly #steps: RunStep[] = [];
  readonly #began = performance.now();
  readonly #strategy: string;
  readonly #version: string;
  readonly #title: string;
  readonly #at: Date;
  #left = 0;
  #answers = ANSWERS;
  #reads = 0;

  constructor(...[strategy, version, title, why, at]: [string, string, string, string, Date]) {
    this.#strategy = strategy;
    this.#version = version;
    this.#title = title;
    this.#at = at;
    this.#step({ kind: "why", text: why });
  }

  #step(step: RunStep): void {
    if (this.#steps.length >= MOST_STEPS) this.#left += 1;
    else this.#steps.push(step);
  }

  /** One thing read for the strategy. Reads of the same tool one after another are one step. */
  read(tool: string, asked: unknown, answer: unknown, ok: boolean, ms: number): void {
    const last = this.#steps.at(-1);
    const same = last?.kind === "read" && last.tool === tool;
    const room =
      this.#reads < MOST_READS_IN_ALL &&
      (same ? last.reads.length < MOST_READS : this.#steps.length < MOST_STEPS);
    if (!room) {
      // Counted where it would have stood, or among the steps not kept.
      if (same) last.left += 1;
      else if (this.#steps.length < MOST_STEPS)
        this.#step({ kind: "read", tool, reads: [], left: 1 });
      else this.#left += 1;
      return;
    }
    // Only what is kept is charged to the answers' budget.
    const said = json(answer);
    const kept = Math.min(said.length, ANSWER, this.#answers);
    this.#answers -= kept;
    this.#reads += 1;
    const read: RunRead = {
      asked: cut(json(asked), ASKED),
      answer: said.slice(0, kept),
      ms: Math.round(ms),
      ok,
      cut: said.length - kept,
    };
    if (same) last.reads.push(read);
    else this.#step({ kind: "read", tool, reads: [read], left: 0 });
  }

  /** What the process told as it happened (wire.ts `note`): a line of log, or a message. */
  heard(note: unknown[]): void {
    const [what, text] = note;
    if (what === "log") this.#step({ kind: "log", text: cut(String(text), WORDS) });
    else if (what === "notify") this.#step({ kind: "notice", text: cut(String(text), WORDS) });
  }

  /** The times it set, as it handed them over with the rest of the call. */
  did(did: unknown[][], m: Manifest): void {
    for (const [what, a, b] of did) {
      if (what === "cron") {
        const title = m.actions[String(a)]?.title ?? String(a);
        const when = b as { cron?: string; at?: string } | null;
        const to = when === null ? "停了" : (when.cron ?? when.at ?? "");
        this.#step({ kind: "cron", title, to });
      }
    }
  }

  /** The fields its manifest names whose word changed in this call. */
  changed(m: Manifest, before: Record<string, unknown>, after: Record<string, unknown>): void {
    for (const [field, { label }] of Object.entries(m.state)) {
      const [from, to] = [word(before[field]), word(after[field])];
      if (from !== to && (from !== null || to !== null))
        this.#step({ kind: "state", label, from: from ?? "", to: to ?? "" });
    }
  }

  order(id: string): void {
    this.#step({ kind: "order", id });
  }

  /** The record of it, as it ended. */
  ended(end: RunRecord["end"], error = ""): RunRecord {
    // Why it failed is always its last step, in place of another where there is no room.
    if (error && this.#steps.length >= MOST_STEPS) {
      this.#steps.pop();
      this.#left += 1;
    }
    if (error) this.#step({ kind: "error", text: cut(error, WORDS) });
    const log = this.#steps.findLast((s) => s.kind === "log");
    const last = error || (log?.kind === "log" ? log.text : "");
    return {
      ...{
        strategy: this.#strategy,
        version: this.#version,
        title: this.#title,
        at: iso(this.#at),
      },
      ...{ took: Math.round(performance.now() - this.#began), end, last: cut(last, 120) },
      ...{ steps: this.#steps, left: this.#left },
    };
  }
}

/** A call that began and never ended: the engine stopped while it ran. Only why it came is known. */
export function cutRecord(
  ...[strategy, version, title, why, at]: [string, string, string, string, string]
): RunRecord {
  return {
    ...{ strategy, version, title, at, took: 0, end: "cut", last: "引擎在运行中停了" },
    steps: [{ kind: "why", text: why }],
    left: 0,
  };
}
