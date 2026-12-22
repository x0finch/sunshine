import { Badge } from "@sunshine/kit/badge";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import type { OrderRecord, StrategyRecord } from "@sunshine/shared/records";
import type { Board } from "@sunshine/shared/views";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { queries, useOwner } from "@/api";
import { Spark } from "@/parts/charts";
import {
  Empty,
  Group,
  Loading,
  Meta,
  OrderRow,
  Page,
  row,
  SIGNABLE,
  VersionsToReview,
} from "@/parts/page";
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
        {s.state === "running" && (s.trouble || s.health === "failing") ? (
          <Badge variant="destructive">
            {s.trouble ? "密钥不能用" : label("strategy_health", s.health)}
          </Badge>
        ) : s.state === "running" ? (
          <Badge variant="outline">{s.own_label}</Badge>
        ) : (
          s.state !== "off" && (
            <Badge variant={s.state === "restarting" ? "destructive" : "outline"}>
              {label("strategy_run", s.state)}
            </Badge>
          )
        )}
        {line && line.length > 1 && (
          <span className="hidden md:block">
            <Spark data={line} tone={tone(pnl)} />
          </span>
        )}
        {s.trades && (
          <span
            className={cn("min-w-16 text-right text-sm whitespace-nowrap tabular-nums", tone(pnl))}
          >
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
  const owner = useOwner();
  if (!data) return <Loading crumbs={[{ text: "总览" }]} />;
  const orders = (title: string, mark: string, list: Board["orders"]) => (
    <Group title={title} count={list.length} state={mark}>
      {list.map((o) => (
        <OrderRow
          key={o.id}
          order={o}
          strategy={data.strategies.find((s) => s.id === o.strategy)?.name}
          signed={data.signed.includes(o.id)}
        />
      ))}
    </Group>
  );
  const toSign = (o: OrderRecord) => SIGNABLE.includes(o.state) && !data.signed.includes(o.id);
  const wait = data.orders.filter(toSign);
  const out = data.orders.filter((o) => !toSign(o));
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
    <Page
      crumbs={[{ text: "总览" }]}
      right={
        data.engine && (
          <Meta>
            已占用 ${data.engine.held}（上限 ${data.engine.total_limit}）
          </Meta>
        )
      }
    >
      {orders(owner ? "等你签名" : "等管理员签名", "waiting", wait)}
      <VersionsToReview versions={data.versions} />
      {orders("处理中", "checking", out)}
      {group("挂了，正在重启", "restarting", ["restarting"])}
      {group("运行中", "running", ["running"])}
      {group("启动或停止中", "starting", ["draft", "starting", "stopping"])}
      {group("已下线", "off", ["off"])}
      <Group title="交易所" count={data.venues.length}>
        {data.venues.map((v) => (
          <Link key={v.id} to="/versions/$id" params={{ id: v.id }} className={row}>
            <span className="min-w-0 truncate font-medium">{v.name}</span>
            <Meta className="ml-auto">v{v.n}</Meta>
          </Link>
        ))}
      </Group>
      {!data.strategies.length && !wait.length && !data.versions.length && (
        <Empty>还没有策略</Empty>
      )}
    </Page>
  );
}
