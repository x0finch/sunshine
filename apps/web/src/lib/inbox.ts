// What the approvals list shows, row by row: what still waits for the human, then what was
// handled or closed. Read from the same rows the pages read; the hashes of what can be signed
// are checked again on each item's own page.
import type { LinkProps } from "@tanstack/react-router";
import { ago } from "./ago";
import type { EnableRequest, EnableRow } from "./enable-row";
import { pendingRow } from "./pending-row";
import { holdLeft } from "./requests";
import { orderNo } from "./short-code";
import type { HeldItem, RecentOrder } from "./server/tables";
import { orderStage, orderTone, type Actor, type OrderReceipt, type Tone } from "./story";
import { signed, waits } from "./waiting";
import { KIND_WORD, SIDE_WORD } from "./run-board";

export type InboxTab = "orders" | "strategies";

export interface InboxItem {
  key: string;
  link: { to: LinkProps["to"]; params: LinkProps["params"] };
  actor: Actor;
  /** Whose avatar: the agent for a version, the strategy for an order. */
  who: string;
  kind: "order" | "version";
  /** `v3` or `#7`, before the title. */
  index: string | null;
  title: string;
  /** What happened, in a line. */
  line: string;
  tone: Tone | null;
  when: string;
  /** Still waiting for the human: a dot before the title. */
  unread: boolean;
}

/** What a person calls a strategy, from the names the console keeps; its id until it has one. */
export type Names = Record<string, { name: string } | undefined>;

const holdLeftOf = (ends: string | undefined, now: number) =>
  ends === undefined ? 0 : Math.max(0, Math.ceil((Date.parse(ends) - now) / 1000));

const nameOf = (names: Names, id: string) => names[id]?.name ?? id;

/** The strategy versions agents asked for: those waiting first, then the rest. */
export function versionItems(
  requests: readonly EnableRequest[],
  rows: ReadonlyMap<string, EnableRow>,
  now: number,
): { waiting: InboxItem[]; history: InboxItem[] } {
  const waiting: InboxItem[] = [];
  const history: InboxItem[] = [];
  for (const r of requests) {
    const one = rows.get(r.manifest);
    const agent = one?.agent ?? r.agentName ?? "未知 Agent";
    const base = {
      key: r.manifest,
      link: { to: "/manifest/$hash" as const, params: { hash: r.manifest } },
      actor: "agent" as const,
      who: agent,
      kind: "version" as const,
      index: r.version === null ? null : `v${r.version}`,
      title: r.name,
      when: ago(r.requestedAt, now),
    };
    // Only how its approval went: whether the strategy then runs is the run page's to say.
    const decision = r.approval?.decision ?? null;
    const left = decision?.status === "held" ? holdLeftOf(decision.hold_ends, now) : 0;
    if (r.rejected) {
      history.push({ ...base, line: "已拒绝", tone: null, unread: false });
    } else if (signed(r) && left > 0) {
      waiting.push({
        ...base,
        line: `你已批准，${left} 秒内可撤销`,
        tone: "moving",
        unread: false,
      });
    } else if (signed(r)) {
      const line =
        decision?.status === "undone"
          ? "已撤销"
          : decision?.status === "refused"
            ? "签名机拒绝"
            : "已批准";
      history.push({ ...base, line, tone: null, unread: false });
    } else if (one?.state === "无法读取") {
      (waits(r) ? waiting : history).push({
        ...base,
        line: "无法读取",
        tone: "waiting",
        unread: waits(r),
      });
    } else if (waits(r)) {
      waiting.push({
        ...base,
        line: `${agent} 提交了${r.version === 1 ? "首个版本" : "新版本"}`,
        tone: "waiting",
        unread: true,
      });
    } else {
      const line = r.version === null ? "已关闭" : `已被 v${r.version + 1} 取代`;
      history.push({ ...base, line, tone: null, unread: false });
    }
  }
  return { waiting, history };
}

/** What an order trades, as its page's title says it: `开仓 卖出 12 张 BTC-… @ 0.0155`. */
export function recentTitle(o: RecentOrder): string {
  const kind = KIND_WORD[o.kind] ?? o.kind;
  if (o.side === null || o.size === null) return kind;
  const what = `${kind} ${SIDE_WORD[o.side] ?? o.side} ${o.size} 张`;
  const where = o.instrument === null ? "" : ` ${o.instrument.replace(/\.OKX$/, "")}`;
  return o.price === null ? `${what}${where}` : `${what}${where} @ ${o.price}`;
}

/** Orders: those waiting for approval and those in their hold, then the latest handled. */
export function orderItems(
  pending: readonly { id: string; body: Record<string, unknown>; submittedAt: string }[],
  held: readonly HeldItem[],
  holdSecs: number,
  recent: readonly RecentOrder[],
  names: Names,
  now: number,
): { waiting: InboxItem[]; history: InboxItem[] } {
  const item = (id: string, body: Record<string, unknown>) => {
    const r = pendingRow({ id, body });
    const name = nameOf(names, r.strategy);
    return {
      key: id,
      link: { to: "/approve/$id" as const, params: { id } },
      actor: "strategy" as const,
      who: name,
      kind: "order" as const,
      index: r.index,
      title: r.what === r.strategy ? "订单" : r.what,
      name,
      readable: r.code !== null,
    };
  };
  const waiting: InboxItem[] = pending.map((p) => {
    const { name, readable, ...base } = item(p.id, p.body);
    return {
      ...base,
      line: readable ? `${name} 要下单` : "无法读取",
      tone: "waiting",
      when: ago(p.submittedAt, now),
      unread: true,
    };
  });
  for (const h of held) {
    const { name: _name, readable: _readable, ...base } = item(h.id, h.body);
    const left = holdLeft(h.approvedAt, holdSecs, now);
    waiting.push({
      ...base,
      line: h.undone ? "已撤销" : left > 0 ? `你已批准，${left} 秒后下单` : "已批准，等签名机下单",
      tone: "moving",
      when: ago(h.approvedAt, now),
      unread: false,
    });
  }
  const shown = new Set([...pending.map((p) => p.id), ...held.map((h) => h.id)]);
  const history: InboxItem[] = recent
    .filter((o) => !shown.has(o.item))
    .map((o) => {
      const receipt: OrderReceipt = { status: o.status, ts: o.ts, detail: o.detail, fill: o.fill };
      const stage = orderStage(
        {
          body: {},
          submittedAt: o.ts,
          rejected: null,
          receipts: [receipt],
          undone: false,
          holdSecs,
        },
        now,
      );
      const name = nameOf(names, o.strategy);
      return {
        key: o.item,
        link: { to: "/approve/$id" as const, params: { id: o.item } },
        actor: "strategy" as const,
        who: name,
        kind: "order" as const,
        index: o.nonce === null ? null : orderNo(o.nonce),
        title: recentTitle(o),
        line: stage.kind === "done" ? stage.word : "已批准",
        tone: orderTone(stage),
        when: ago(o.ts, now),
        unread: false,
      };
    });
  return { waiting, history };
}
