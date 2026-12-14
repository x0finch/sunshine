import { Button } from "@sunshine/ui/components/motion/button";
import { Sparkline } from "@sunshine/ui/components/charts/sparkline";
import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { EnvBadge } from "@/components/badge";
import { Figure } from "@/components/figure";
import { LimitBar } from "@/components/limit-bar";
import { trade } from "@/components/order-list";
import { capped, RailDot, type RailItem } from "@/components/rail-list";
import { Empty } from "@/components/page";
import { BoardPending } from "@/components/route-states";
import { StateWord } from "@/components/state-word";
import { Unread } from "@/components/unread";
import { Muted, PHONE, RowOpen, Table, Td, TIGHT, Tr } from "@/components/table";
import { pendingRow } from "@/lib/pending-row";
import {
  amount,
  beatText,
  changeTone,
  fullest,
  needs,
  RECEIPT_WORD,
  runBoard,
  runState,
  shortInstrument,
  signedAmount,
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
import { TODAY_NOTE, when } from "@/lib/run-history";
import { head } from "@/lib/titles";
import { soft, STALE_SECS } from "@/lib/soft";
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

const NUMBER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

const REFUSED = new Set(["rejected", "refused"]);

/** How the table is ordered: what needs the human first (#72), or by the header clicked. */
type Sort = "needs" | "name" | "today" | "beat";

function sorted(rows: RunRow[], sort: Sort, up: boolean): RunRow[] {
  if (sort === "needs") return rows;
  const key = (r: RunRow): number | string =>
    sort === "name"
      ? r.name
      : sort === "today"
        ? (r.today ?? Number.POSITIVE_INFINITY)
        : (r.heartbeat.ageSecs ?? Number.POSITIVE_INFINITY);
  const out = [...rows].sort((a, b) => {
    const x = key(a);
    const y = key(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return up ? out : out.reverse();
}

/** The positions in a row: the first instrument, and how many more (#72 field definitions). */
function Positions(props: { row: RunRow }) {
  const [first, ...rest] = props.row.positions;
  if (first === undefined) return <Muted>—</Muted>;
  return (
    <span className="flex min-w-0 items-baseline gap-2 font-mono tabular-nums">
      <span className="shrink-0">{signed(first.contracts)}</span>
      <span className="truncate">{shortInstrument(first.instrument)}</span>
      {rest.length > 0 && (
        <span className="shrink-0 font-sans text-muted-foreground">{`等 ${rest.length + 1} 个`}</span>
      )}
    </span>
  );
}

const signed = (contracts: string) => (Number(contracts) > 0 ? `+${contracts}` : contracts);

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
  // The oldest account a figure sums; past STALE_SECS it shows in the secondary colour with
  // its age (#72 common), and a lost heartbeat says the rest under "needs you".
  const ages = board.rows.flatMap((r) =>
    r.heartbeat.ageSecs === null ? [] : [r.heartbeat.ageSecs],
  );
  const oldest = ages.length === 0 ? null : Math.max(...ages);
  const stale = (age: number | null) => age !== null && age > STALE_SECS;
  const asOf = (age: number) => when(new Date(now - age * 1000).toISOString(), now);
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
    dot: REFUSED.has(o.status) ? "bad" : "none",
    title: (
      <>
        <span>{nameOf(o.strategy)}</span>
        {` ${trade(o)}`}
        {o.instrument !== null && (
          <span className="font-mono">{` ${shortInstrument(o.instrument)}`}</span>
        )}
        {`  ${RECEIPT_WORD[o.status] ?? o.status}`}
        {o.fill !== null && ` ${o.fill.size} @ ${o.fill.avg_price}`}
      </>
    ),
    at: o.ts,
    onOpen: () => open({ kind: "run", id: o.strategy }),
  }));

  return (
    <>
      {/* The board opens on its figures, as #72 desktop 1 draws it; the title is for readers. */}
      <h1 className="sr-only">运行</h1>
      {/* ≥1280 px: the board, and what needs you and what happened in a right rail beside it,
          set off by the one hairline (#72 common). Narrower, what needs you folds into one line
          above the board, and what happened follows it; a phone leaves what happened out. */}
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_17.5rem] xl:gap-0">
        <div className="flex min-w-0 flex-col gap-12 xl:pr-10">
          {needItems.length > 0 && (
            <div className="order-1 max-md:order-2 xl:hidden">
              <NeedsLine items={needItems} now={now} />
            </div>
          )}
          <div className="order-2 grid grid-cols-2 gap-x-6 gap-y-8 max-md:order-1 lg:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]">
            <Figure
              className="max-md:col-span-2"
              label="总权益（BTC）"
              value={amount(f.equity)}
              tone={stale(oldest) ? "text-muted-foreground" : undefined}
              change={{
                text: `${f.today === null ? "—" : signedAmount(f.today)}${
                  oldest !== null && stale(oldest) ? `  ${asOf(oldest)}` : ""
                }`,
                tone:
                  f.today === null || stale(oldest) ? "text-muted-foreground" : changeTone(f.today),
                title: TODAY_NOTE,
              }}
            />
            <Figure className="max-md:hidden" label="运行中" value={`${f.running}/${f.total}`} />
            <Figure className="max-md:hidden" label="持仓张数" value={NUMBER.format(f.contracts)} />
            <Figure
              className="max-md:hidden"
              label="非正常"
              value={String(f.notActive)}
              tone={f.notActive > 0 ? "text-warn" : undefined}
            />
          </div>

          <div className="order-3 flex flex-col gap-12">
            {board.rows.length === 0 ? (
              <Empty>暂无上线的策略</Empty>
            ) : (
              <>
                <ul aria-label="策略" className="flex flex-col gap-8 md:hidden">
                  {rows.map((r) => (
                    <PhoneRow key={r.id} row={r} onOpen={() => open({ kind: "run", id: r.id })} />
                  ))}
                </ul>
                <div className="max-md:hidden">
                  <Table
                    label="策略"
                    cols="minmax(7.5rem,1fr) 3.5rem 4rem minmax(7.5rem,1.2fr) 4.5rem 3rem 5.5rem 4rem"
                    midCols="minmax(7.5rem,1fr) 3.5rem 4rem minmax(7.5rem,1.2fr) 4.5rem 4rem"
                    wideOnly={[5, 6]}
                    tight
                    head={[
                      by("name", "策略"),
                      "盘别",
                      "状态",
                      "持仓",
                      by("today", "今日"),
                      "7 天",
                      "今日用量 (UTC)",
                      by("beat", "心跳"),
                    ]}
                  >
                    {rows.map((r) => {
                      const state = runState(r);
                      const use = fullest(r.usage);
                      return (
                        <Tr key={r.id} className={cn("lg:min-h-16", TIGHT)}>
                          <Td className={PHONE.title}>
                            <RowOpen onOpen={() => open({ kind: "run", id: r.id })}>
                              {r.name}
                            </RowOpen>
                          </Td>
                          <Td className={PHONE.hidden}>
                            <EnvBadge env={r.env} />
                          </Td>
                          <Td className={PHONE.side}>
                            <StateWord tone={state.tone}>{state.word}</StateWord>
                          </Td>
                          <Td
                            className={cn(
                              PHONE.meta,
                              stale(r.heartbeat.ageSecs) && "text-muted-foreground",
                            )}
                          >
                            <Positions row={r} />
                          </Td>
                          <Td className={cn(PHONE.hidden, "justify-end")}>
                            <span
                              className={cn(
                                "truncate font-mono tabular-nums",
                                stale(r.heartbeat.ageSecs)
                                  ? "text-muted-foreground"
                                  : changeTone(r.today),
                              )}
                            >
                              {signedAmount(r.today)}
                            </span>
                          </Td>
                          <Td className={PHONE.wide}>
                            {r.trend.length < 2 ? (
                              <Muted>—</Muted>
                            ) : (
                              <Sparkline
                                className="w-full"
                                data={r.trend}
                                label={`${r.name} 7 天权益`}
                                color="var(--chart-1)"
                                height={24}
                              />
                            )}
                          </Td>
                          <Td className={PHONE.wide}>
                            {use === null ? (
                              <Muted>—</Muted>
                            ) : (
                              <span
                                className="w-full"
                                title={r.usage
                                  .map((u) => `${u.label} ${u.used}/${u.cap}`)
                                  .join("\n")}
                              >
                                <LimitBar
                                  used={use.used}
                                  cap={use.cap}
                                  near={use.near}
                                  label={use.label}
                                />
                              </span>
                            )}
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

/** A titled list of the right rail. */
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
 * Below 1280 px what needs you is one line above the board (#72 common, phone 1): the one thing,
 * or how many there are; a press shows them all.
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

/** A strategy on a phone (#72 phone 1): name and state; today's change and its trend. */
function PhoneRow(props: { row: RunRow; onOpen: () => void }) {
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
          <EnvBadge env={r.env} />
        </div>
        <StateWord tone={state.tone} className="text-sm">
          {state.word}
        </StateWord>
      </div>
      <div className="flex w-32 shrink-0 flex-col items-end gap-1">
        <span
          className={cn(
            "font-mono text-base tabular-nums",
            r.heartbeat.ageSecs !== null && r.heartbeat.ageSecs > STALE_SECS
              ? "text-muted-foreground"
              : changeTone(r.today),
          )}
        >
          {signedAmount(r.today)}
        </span>
        {r.trend.length >= 2 && (
          <Sparkline
            className="w-full"
            data={r.trend}
            label={`${r.name} 7 天权益`}
            color="var(--chart-1)"
            height={20}
          />
        )}
      </div>
    </li>
  );
}
