import { Badge } from "@sunshine/kit/badge";
import { cn } from "@sunshine/kit/utils";
import type { StrategyRecord } from "@sunshine/shared/records";
import type { Board } from "@sunshine/shared/views";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { queries } from "@/api";
import { Spark } from "@/parts/charts";
import { Empty, Group, Loading, Meta, OrderRow, Page, row, SIGNABLE } from "@/parts/page";
import { ago, KINDS, money, tone } from "@/words";

export const Route = createFileRoute("/")({ component: Overview });

function Row({ s, board }: { s: StrategyRecord; board: Board }) {
  const line = board.sparks[s.id];
  const pnl = s.trades ? s.report.pnl : undefined;
  return (
    <Link to="/strategies/$id" params={{ id: s.id }} className={row}>
      <span className="min-w-0 truncate font-medium">{s.name}</span>
      <Meta className="hidden md:inline">{KINDS[s.kind]}</Meta>
      <span className="ml-auto flex shrink-0 items-center gap-2 md:gap-3">
        {s.opens === "paused" && <Badge variant="outline">已暂停</Badge>}
        {board.versions.some((v) => v.package === s.id && v.state === "submitted") && (
          <Badge variant="outline" className="hidden md:inline-flex">
            有新版本
          </Badge>
        )}
        {s.state !== "off" && <Badge variant="outline">{s.own_label}</Badge>}
        {line && line.length > 1 && (
          <span className="hidden md:block">
            <Spark data={line} tone={tone(pnl)} />
          </span>
        )}
        {s.trades && (
          <span className={cn("w-16 text-right text-sm tabular-nums", tone(pnl))}>
            {money(pnl)}
          </span>
        )}
        <Meta className="hidden w-16 text-right md:inline">{ago(s.updated_at)}</Meta>
      </span>
    </Link>
  );
}

function Overview() {
  const { data } = useQuery(queries.board);
  if (!data) return <Loading crumbs={[{ text: "总览" }]} />;
  const wait = data.orders.filter((o) => SIGNABLE.includes(o.state));
  const group = (title: string, mark: string, states: string[]) => {
    const list = data.strategies.filter((s) => states.includes(s.state));
    return (
      <Group title={title} count={list.length} state={mark}>
        {list.map((s) => (
          <Row key={s.id} s={s} board={data} />
        ))}
      </Group>
    );
  };
  return (
    <Page crumbs={[{ text: "总览" }]}>
      <Group title="等你签名" count={wait.length} state="waiting">
        {wait.map((o) => (
          <OrderRow
            key={o.id}
            order={o}
            strategy={data.strategies.find((s) => s.id === o.strategy)?.name}
          />
        ))}
      </Group>
      {group("运行中", "running", ["running"])}
      {group("正在变化", "starting", ["draft", "starting", "restarting", "stopping"])}
      {group("已下线", "off", ["off"])}
      {!data.strategies.length && !wait.length && (
        <Empty>
          {data.versions.length
            ? "还没有策略在运行，审批里有版本等你审核"
            : "还没有策略。在“用户”里添加 Agent，让它提交一个"}
        </Empty>
      )}
    </Page>
  );
}
