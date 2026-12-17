// What the approvals list shows, row by row: what still waits for the human, then what was
// handled or closed. Read from the same rows the pages read; the hashes of what can be signed
// are checked again on each item's own page.
import type { LinkProps } from "@tanstack/react-router";
import { ago } from "./ago";
import type { EnableRequest, EnableRow } from "./enable-row";
import { KIND } from "./manifest";
import { pendingRow } from "./pending-row";
import { orderNo } from "./short-code";
import type { HeldItem, RecentOrder } from "./server/tables";
import { HOLDER_NAME, type Actor, type Tone } from "./story";
import { versionApproval } from "./waiting";
import { deriveApproval, LABEL, orderSigner, todo, type ApprovalState } from "./approval-state";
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
  line: string;
  tone: Tone | null;
  when: string;
  /** Still waiting for the human to decide it. */
  unread: boolean;
  /** What kind of thing it is when the list holds more than one: 数据源 on a source's version. */
  label?: string;
}

/** What a person calls a strategy, from the names the console keeps; its id until it has one. */
export type Names = Record<string, { name: string } | undefined>;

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
      ...(one?.mode === "source" ? { label: KIND.source } : {}),
    };
    // Only how its approval went (contracts/approval_states.json): whether the strategy then
    // runs is the run page's to say.
    const a = versionApproval(r, now);
    const unreadable = one?.state === "无法读取" && a.state === "waiting";
    const line =
      a.state === "waiting"
        ? unreadable
          ? "无法读取"
          : `${agent} 提交了${r.version === 1 ? "首个版本" : "新版本"}`
        : a.state === "holding"
          ? `你已批准，${a.left} 秒内可撤销`
          : a.state === "closed"
            ? a.line
            : a.state === "refused" && one?.mode === "source"
              ? `${HOLDER_NAME.supervisor}拒绝`
              : LABEL[a.state];
    (todo(a) ? waiting : history).push({
      ...base,
      line,
      tone: a.state === "waiting" ? "waiting" : a.state === "holding" ? "moving" : null,
      unread: a.state === "waiting",
    });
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
  // Only how each approval went (contracts/approval_states.json): what the order did at the
  // venue after it is the order page's to say.
  const row = (
    base: Omit<ReturnType<typeof item>, "name" | "readable">,
    a: ApprovalState,
    asked: string,
    when: string,
  ): InboxItem => ({
    ...base,
    line:
      a.state === "waiting"
        ? asked
        : a.state === "holding"
          ? `你已批准，${a.left} 秒内可撤销`
          : a.state === "closed"
            ? a.line
            : LABEL[a.state],
    tone: a.state === "waiting" ? "waiting" : a.state === "holding" ? "moving" : null,
    when: ago(when, now),
    unread: a.state === "waiting",
  });
  const waiting: InboxItem[] = [];
  const history: InboxItem[] = [];
  const place = (a: ApprovalState, r: InboxItem) => (todo(a) ? waiting : history).push(r);
  for (const p of pending) {
    const { name, readable, ...base } = item(p.id, p.body);
    const expires = Date.parse(String(p.body.expires_at));
    const a = deriveApproval({
      rejected: false,
      signed: false,
      signer: null,
      hold_ends: null,
      closed: Number.isFinite(expires) && expires <= now ? { by: "expired" } : null,
      now,
    });
    place(a, row(base, a, readable ? `${name} 要下单` : "无法读取", p.submittedAt));
  }
  for (const h of held) {
    const { name: _name, readable: _readable, ...base } = item(h.id, h.body);
    const ends = new Date(Date.parse(h.approvedAt) + holdSecs * 1000).toISOString();
    const a = deriveApproval({
      rejected: false,
      signed: true,
      signer: orderSigner("accepted", h.undone),
      hold_ends: ends,
      closed: null,
      now,
    });
    place(a, row(base, a, "", h.approvedAt));
  }
  const shown = new Set([...pending.map((p) => p.id), ...held.map((h) => h.id)]);
  for (const o of recent) {
    if (shown.has(o.item)) continue;
    const name = nameOf(names, o.strategy);
    const base = {
      key: o.item,
      link: { to: "/approve/$id" as const, params: { id: o.item } },
      actor: "strategy" as const,
      who: name,
      kind: "order" as const,
      index: o.nonce === null ? null : orderNo(o.nonce),
      title: recentTitle(o),
    };
    // An expiry the signer wrote is of a request nobody approved in time, or one the human
    // rejected: the signer never learns of a rejection and lets the item expire.
    const expired = o.status === "expired";
    const a = deriveApproval({
      rejected: o.rejected,
      signed: !expired,
      signer: orderSigner(o.status, false),
      hold_ends: null,
      closed: expired ? { by: "expired" } : null,
      now,
    });
    place(a, row(base, a, "", o.ts));
  }
  return { waiting, history };
}
