import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { Badge, type Tone } from "@/components/badge";
import { Empty, PageHead, Section } from "@/components/page";
import { Muted, PHONE, RowOpen, Table, Td, Tr } from "@/components/table";
import { ago } from "@/lib/ago";
import { pendingRow } from "@/lib/pending-row";
import {
  KIND_WORD,
  RECEIPT_WORD,
  beatText,
  fullest,
  needs,
  positionsText,
  runBoard,
  runState,
  type Need,
} from "@/lib/run-board";
import {
  getRunBoard,
  listEnableRequests,
  listPending,
  listRecentReceipts,
} from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { overtaken } from "@/lib/waiting";

export const Route = createFileRoute("/_authed/")({
  loader: async () => {
    const [facts, items, requests, recent] = await Promise.all([
      getRunBoard(),
      listPending(),
      listEnableRequests(),
      listRecentReceipts({ data: undefined }),
    ]);
    return { facts, items, requests, recent };
  },
  head,
  component: RunBoard,
});

const NUMBER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function Figure(props: { label: string; value: string; tone?: "warn" }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-sm text-muted-foreground">{props.label}</span>
      <span
        className={cn(
          "truncate font-mono text-2xl font-semibold tabular-nums",
          props.tone === "warn" && "text-warn",
        )}
      >
        {props.value}
      </span>
    </div>
  );
}

const NEED_TONE: Record<Need["tone"], Tone> = { bad: "danger", warn: "warning" };

function RunBoard() {
  const { facts, items, requests, recent } = Route.useLoaderData();
  const navigate = useNavigate();
  // Fixed while the page is open, so the server's markup and the browser's agree.
  const [now] = useState(() => Date.parse(facts.now));
  const board = runBoard({ ...facts, now });
  const waiting = needs(board, {
    orders: items.map((item) => ({
      id: item.id,
      title: pendingRow(item).text,
      at: item.submittedAt,
    })),
    versions: requests.filter((r) => !overtaken(r)).length,
  });
  const open = (to: Need["to"]) => {
    if (to.kind === "approve") void navigate({ to: "/approve/$id", params: { id: to.id } });
    else if (to.kind === "run") void navigate({ to: "/run/$id", params: { id: to.id } });
    else void navigate({ to: to.kind === "approvals" ? "/approvals" : "/strategies" });
  };
  const f = board.figures;

  return (
    <>
      <PageHead title="运行" />
      <div className="grid grid-cols-2 gap-x-6 gap-y-8 lg:grid-cols-4">
        <Figure label="权益" value={f.equity === null ? "—" : NUMBER.format(f.equity)} />
        <Figure label="运行中" value={`${f.running}/${f.total}`} />
        <Figure label="持仓张数" value={NUMBER.format(f.contracts)} />
        <Figure
          label="非正常"
          value={String(f.notActive)}
          tone={f.notActive > 0 ? "warn" : undefined}
        />
      </div>

      {waiting.length > 0 && (
        <Section title="需要你处理">
          <Table label="需要你处理" cols="6rem minmax(0,1fr) 7rem">
            {waiting.map((n) => (
              <Tr key={n.key}>
                <Td className={PHONE.meta}>
                  <Badge tone={NEED_TONE[n.tone]}>{n.tone === "bad" ? "紧急" : "待处理"}</Badge>
                </Td>
                <Td className={PHONE.title}>
                  <RowOpen onOpen={() => open(n.to)}>{n.title}</RowOpen>
                </Td>
                <Td className={cn(PHONE.side, "lg:justify-end")}>
                  {n.at !== null && (
                    <span suppressHydrationWarning className="text-xs text-muted-foreground">
                      {ago(n.at, now)}
                    </span>
                  )}
                </Td>
              </Tr>
            ))}
          </Table>
        </Section>
      )}

      <Section title="策略">
        {board.rows.length === 0 ? (
          <Empty>暂无上线的策略</Empty>
        ) : (
          <Table
            label="策略"
            cols="minmax(0,1.2fr) 7rem minmax(0,1.4fr) 8rem 6rem"
            head={["策略", "状态", "持仓", "用量", "心跳"]}
          >
            {board.rows.map((r) => {
              const state = runState(r);
              const use = fullest(r.usage);
              return (
                <Tr key={r.id}>
                  <Td className={PHONE.title}>
                    <RowOpen mono onOpen={() => open({ kind: "run", id: r.id })}>
                      {r.id}
                    </RowOpen>
                  </Td>
                  <Td className={PHONE.side}>
                    <Badge tone={state.tone}>{state.word}</Badge>
                  </Td>
                  <Td className={PHONE.meta}>
                    {r.positions.length === 0 ? (
                      <Muted>无持仓</Muted>
                    ) : (
                      <span className="truncate font-mono">{positionsText(r)}</span>
                    )}
                  </Td>
                  <Td className={PHONE.hidden}>
                    {use === null ? (
                      <Muted>—</Muted>
                    ) : (
                      <span className={cn("truncate tabular-nums", use.near && "text-warn")}>
                        {`${use.label} ${use.used}/${use.cap}`}
                      </span>
                    )}
                  </Td>
                  <Td className={PHONE.hidden}>
                    <Muted className={r.heartbeat.lost ? "text-destructive" : undefined}>
                      {beatText(r.heartbeat)}
                    </Muted>
                  </Td>
                </Tr>
              );
            })}
          </Table>
        )}
      </Section>

      <Section title="最近">
        {recent.length === 0 ? (
          <Empty>暂无订单</Empty>
        ) : (
          <Table
            label="最近"
            cols="minmax(0,1fr) 5rem 6rem 7rem"
            head={["策略", "动作", "状态", "时间"]}
          >
            {recent.map((x) => (
              <Tr key={`${x.item}:${x.status}:${x.ts}`}>
                <Td className={PHONE.title}>
                  <RowOpen mono onOpen={() => open({ kind: "run", id: x.strategy })}>
                    {x.strategy}
                  </RowOpen>
                </Td>
                <Td className={PHONE.meta}>
                  <Muted>{KIND_WORD[x.kind] ?? x.kind}</Muted>
                </Td>
                <Td className={PHONE.side}>
                  <Badge
                    tone={x.status === "rejected" || x.status === "refused" ? "danger" : "neutral"}
                  >
                    {RECEIPT_WORD[x.status] ?? x.status}
                  </Badge>
                </Td>
                <Td className={PHONE.hidden}>
                  <span suppressHydrationWarning className="text-xs text-muted-foreground">
                    {ago(x.ts, now)}
                  </span>
                </Td>
              </Tr>
            ))}
          </Table>
        )}
      </Section>
    </>
  );
}
