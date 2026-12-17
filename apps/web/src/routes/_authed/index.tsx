import { Button } from "@sunshine/ui/components/motion/button";
import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { Badge, EnvBadge } from "@/components/badge";
import { Figure } from "@/components/figure";
import { trade } from "@/components/order-list";
import { capped, RailDot, type RailItem } from "@/components/rail-list";
import { Empty } from "@/components/page";
import { BoardPending } from "@/components/route-states";
import { StateWord } from "@/components/state-word";
import { Unread } from "@/components/unread";
import { Muted, PHONE, RowOpen, Table, Td, TIGHT, Tr } from "@/components/table";
import { KIND } from "@/lib/manifest";
import { pendingRow } from "@/lib/pending-row";
import { relativeTime } from "@/lib/commands";
import { isRefusal, statusWord } from "@/lib/receipt-status";
import {
  beatText,
  instrumentName,
  needs,
  runBoard,
  runState,
  type Need,
  type RunRow,
} from "@/lib/run-board";
import {
  getRunBoard,
  listEnableRequests,
  listPending,
  listRecentOrders,
  listStrategyNames,
} from "@/lib/server/console-fns";
import { when } from "@/lib/run-history";
import { head } from "@/lib/titles";
import { soft } from "@/lib/soft";
import { useRefresh } from "@/lib/use-refresh";
import { waits } from "@/lib/waiting";

export const Route = createFileRoute("/_authed/")({
  loader: async () => {
    // The board itself is the page; the rest are blocks that may fail on their own.
    const [facts, items, requests, recent, names] = await Promise.all([
      getRunBoard(),
      soft(listPending()),
      soft(listEnableRequests()),
      soft(listRecentOrders({ data: undefined })),
      soft(listStrategyNames()),
    ]);
    return { facts, items, requests, recent, names };
  },
  head,
  pendingComponent: BoardPending,
  component: RunBoard,
});

/** How the table is ordered: what needs the human first, or by the header clicked. */
type Sort = "needs" | "name" | "next" | "beat";

function sorted(rows: RunRow[], sort: Sort, up: boolean): RunRow[] {
  if (sort === "needs") return rows;
  const key = (r: RunRow): number | string =>
    sort === "name"
      ? r.name
      : sort === "next"
        ? nextAt(r)
        : (r.heartbeat.ageSecs ?? Number.POSITIVE_INFINITY);
  const out = [...rows].sort((a, b) => {
    const x = key(a);
    const y = key(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return up ? out : out.reverse();
}

/** When the strategy said it decides next, as a sort key: none last. */
const nextAt = (r: RunRow): number => {
  const at = r.report?.next_at;
  return at == null ? Number.POSITIVE_INFINITY : Date.parse(at);
};

/** The strategy's next decision, in the viewer's own time; "—" when it gave none. */
function Next(props: { row: RunRow; now: number }) {
  const at = props.row.report?.next_at;
  if (at == null) return <Muted>—</Muted>;
  const t = relativeTime(at, props.now);
  return (
    <span suppressHydrationWarning title={t.exact}>
      {t.text}
    </span>
  );
}

function RunBoard() {
  const { facts, items, requests, recent, names } = Route.useLoaderData();
  const nameOf = (id: string) => names?.[id]?.name ?? id;
  const navigate = useNavigate();
  const [sort, setSort] = useState<{ by: Sort; up: boolean }>({ by: "needs", up: true });
  useRefresh();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const board = runBoard({ ...facts, now });
  const pendingIds = new Set((items ?? []).map((i) => i.id));
  const waiting = needs(board, {
    orders: (items ?? []).map((item) => ({
      id: item.id,
      title: pendingRow(
        item,
        typeof item.body.strategy === "string" ? nameOf(item.body.strategy) : undefined,
      ).text,
      at: item.submittedAt,
    })),
    versions: (requests ?? []).filter(waits).length,
  });
  const open = (to: Need["to"]) => {
    if (to.kind === "approve") void navigate({ to: "/approve/$id", params: { id: to.id } });
    else if (to.kind === "run") void navigate({ to: "/run/$id", params: { id: to.id } });
    else if (to.kind === "approvals")
      void navigate({ to: "/approvals", search: { tab: "strategies" } });
    else void navigate({ to: "/strategies" });
  };
  const f = board.figures;
  const rows = sorted(board.rows, sort.by, sort.up);
  const by = (key: Sort, label: string) => (
    <button
      type="button"
      onClick={() =>
        setSort((s) => (s.by === key ? { by: key, up: !s.up } : { by: key, up: true }))
      }
      className="rounded-full outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      aria-sort={sort.by === key ? (sort.up ? "ascending" : "descending") : undefined}
    >
      {sort.by === key ? `${label} ${sort.up ? "↑" : "↓"}` : label}
    </button>
  );

  const needItems: RailItem[] = waiting.map((n) => ({
    key: n.key,
    dot: n.tone,
    title: n.title,
    at: n.at,
    onOpen: () => open(n.to),
    action:
      n.to.kind === "approve" && pendingIds.has(n.to.id) ? (
        <Button size="sm" onClick={() => open(n.to)}>
          批准
        </Button>
      ) : undefined,
  }));
  const recentItems: RailItem[] = (recent ?? []).map((o) => ({
    key: o.item,
    dot: isRefusal(o.status) ? "bad" : "none",
    title: (
      <>
        <span>{nameOf(o.strategy)}</span>
        {` ${trade(o)}`}
        {o.instrument !== null && (
          <span className="font-mono">{` ${instrumentName(o.instrument)}`}</span>
        )}
        {`  ${statusWord(o.status)}`}
        {o.fill !== null && ` ${o.fill.size} @ ${o.fill.avg_price}`}
      </>
    ),
    at: o.ts,
    onOpen: () => open({ kind: "run", id: o.strategy }),
  }));

  return (
    <>
      {/* The board opens on its figures; the title is for readers. */}
      <h1 className="sr-only">运行</h1>
      {/* ≥1280 px: the board, and what needs you and what happened in a right rail beside it,
          set off by the one hairline. Narrower, what needs you folds into one line
          above the board, and what happened follows it; a phone leaves what happened out. */}
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_17.5rem] xl:gap-0">
        <div className="flex min-w-0 flex-col gap-12 xl:pr-10">
          {needItems.length > 0 && (
            <div className="order-1 max-md:order-2 xl:hidden">
              <NeedsLine items={needItems} now={now} />
            </div>
          )}
          <div className="order-2 grid grid-cols-2 gap-x-6 gap-y-8 max-md:order-1 lg:grid-cols-4">
            <Figure label="运行中" value={`${f.running}/${f.total}`} />
            <Figure
              label="心跳中断"
              value={String(f.lost)}
              tone={f.lost > 0 ? "text-destructive" : undefined}
            />
          </div>

          <div className="order-3 flex flex-col gap-12">
            {board.rows.length === 0 ? (
              <Empty>暂无上线的策略</Empty>
            ) : (
              <>
                <ul aria-label="策略" className="flex flex-col gap-8 md:hidden">
                  {rows.map((r) => (
                    <PhoneRow
                      key={r.id}
                      row={r}
                      now={now}
                      onOpen={() => open({ kind: "run", id: r.id })}
                    />
                  ))}
                </ul>
                <div className="max-md:hidden">
                  <Table
                    label="策略"
                    cols="minmax(7.5rem,1fr) 3.5rem 4rem 4.5rem minmax(10rem,2fr) 6rem 4rem"
                    midCols="minmax(7.5rem,1fr) 3.5rem 4rem 4.5rem 6rem 4rem"
                    wideOnly={[4]}
                    tight
                    head={[
                      by("name", "策略"),
                      "盘别",
                      "状态",
                      "策略状态",
                      "摘要",
                      by("next", "下次决策"),
                      by("beat", "心跳"),
                    ]}
                  >
                    {rows.map((r) => {
                      const state = runState(r);
                      return (
                        <Tr key={r.id} className={cn("lg:min-h-16", TIGHT)}>
                          <Td className={cn(PHONE.title, "gap-2")}>
                            <RowOpen onOpen={() => open({ kind: "run", id: r.id })}>
                              {r.name}
                            </RowOpen>
                            {r.source && <Badge>{KIND.source}</Badge>}
                          </Td>
                          <Td className={PHONE.hidden}>
                            <EnvBadge env={r.env} />
                          </Td>
                          <Td className={PHONE.side}>
                            <StateWord tone={state.tone}>{state.word}</StateWord>
                          </Td>
                          <Td className={PHONE.meta}>
                            {r.report?.state === undefined ? (
                              <Muted>—</Muted>
                            ) : (
                              <span className="truncate">{r.report.state}</span>
                            )}
                          </Td>
                          <Td className={PHONE.wide}>
                            {r.report === null ? (
                              <Muted>—</Muted>
                            ) : (
                              <span className="truncate" title={r.report.summary}>
                                {r.report.summary}
                              </span>
                            )}
                          </Td>
                          <Td className={PHONE.hidden}>
                            <Next row={r} now={now} />
                          </Td>
                          <Td className={cn(PHONE.hidden, "justify-end")}>
                            <Muted className={r.heartbeat.lost ? "text-destructive" : undefined}>
                              {beatText(r.heartbeat)}
                            </Muted>
                          </Td>
                        </Tr>
                      );
                    })}
                  </Table>
                </div>
              </>
            )}

            <div className="max-md:hidden xl:hidden">
              <Rail
                title="最近"
                items={recentItems}
                now={now}
                empty="暂无订单"
                unread={recent === null}
              />
            </div>
          </div>
        </div>

        <aside className="flex min-w-0 flex-col gap-12 border-l border-border pl-10 max-xl:hidden">
          {(needItems.length > 0 || items === null) && (
            <Rail title="需要你处理" items={needItems} now={now} unread={items === null} />
          )}
          <Rail
            title="最近"
            items={recentItems}
            now={now}
            empty="暂无订单"
            unread={recent === null}
          />
        </aside>
      </div>
    </>
  );
}

function Rail(props: {
  title: string;
  items: RailItem[];
  now: number;
  empty?: string;
  unread?: boolean;
}) {
  const [all, setAll] = useState(false);
  const { shown, more } = capped(props.items, all);
  return (
    <section className="flex flex-col gap-6">
      <h2 className="text-lg font-semibold">{props.title}</h2>
      {props.items.length === 0 ? (
        !props.unread &&
        props.empty !== undefined && <p className="text-sm text-muted-foreground">{props.empty}</p>
      ) : (
        <ul aria-label={props.title} className="flex flex-col gap-6">
          {shown.map((item) => (
            <RailEntry key={item.key} item={item} now={props.now} />
          ))}
          {more > 0 && (
            <li className="pl-5">
              <button
                type="button"
                onClick={() => setAll(true)}
                className="rounded-full text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                {`还有 ${more} 项 →`}
              </button>
            </li>
          )}
        </ul>
      )}
      {props.unread && <Unread />}
    </section>
  );
}

function RailEntry(props: { item: RailItem; now: number }) {
  const { item } = props;
  return (
    <li className="relative flex items-start gap-3">
      <RailDot dot={item.dot} />
      <div className="flex min-w-0 flex-col items-start gap-1">
        <button
          type="button"
          data-row-open=""
          onClick={item.onOpen}
          className="text-left text-sm break-words outline-none after:absolute after:-inset-x-3 after:-inset-y-3 after:rounded-2xl focus-visible:after:outline-2 focus-visible:after:outline-ring"
        >
          {item.title}
        </button>
        {item.at !== null && (
          <span suppressHydrationWarning className="text-xs text-muted-foreground">
            {when(item.at, props.now)}
          </span>
        )}
        {item.action !== undefined && <div className="relative z-10 pt-2">{item.action}</div>}
      </div>
    </li>
  );
}

/**
 * Below 1280 px what needs you is one line above the board: the one thing, or how many there
 * are; a press shows them all.
 */
function NeedsLine(props: { items: RailItem[]; now: number }) {
  const [openList, setOpen] = useState(false);
  const one = props.items.length === 1 ? props.items[0] : null;
  const worst = props.items.some((i) => i.dot === "bad") ? "bad" : "warn";
  if (openList) return <Rail title="需要你处理" items={props.items} now={props.now} />;
  return (
    <button
      type="button"
      onClick={() => (one !== null ? one.onOpen() : setOpen(true))}
      className={cn(
        "flex items-center gap-3 rounded-full text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
        worst === "bad" ? "text-destructive" : "text-warn",
      )}
    >
      <RailDot dot={worst} />
      <span className="min-w-0 break-words">
        {one !== null ? (one.title as ReactNode) : `${props.items.length} 项需要你处理`}
      </span>
    </button>
  );
}

/** A strategy on a phone: name and state; its own state and next decision. */
function PhoneRow(props: { row: RunRow; now: number; onOpen: () => void }) {
  const r = props.row;
  const state = runState(r);
  return (
    <li className="relative flex items-start justify-between gap-6">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            data-row-open=""
            onClick={props.onOpen}
            className="truncate text-left text-base font-semibold outline-none after:absolute after:-inset-3 after:rounded-2xl focus-visible:after:outline-2 focus-visible:after:outline-ring"
          >
            {r.name}
          </button>
          {r.source && <Badge>{KIND.source}</Badge>}
          <EnvBadge env={r.env} />
        </div>
        <StateWord tone={state.tone} className="text-sm">
          {state.word}
        </StateWord>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1 text-sm">
        <span>{r.report?.state ?? <Muted>—</Muted>}</span>
        <span className="text-muted-foreground">
          <Next row={r} now={props.now} />
        </span>
      </div>
    </li>
  );
}
