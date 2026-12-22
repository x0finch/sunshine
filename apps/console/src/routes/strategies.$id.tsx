import { Badge } from "@sunshine/kit/badge";
import { Button } from "@sunshine/kit/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sunshine/kit/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sunshine/kit/dialog";
import { Mark } from "@sunshine/kit/mark";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import { PLATFORM_COMMANDS } from "@sunshine/shared/package";
import type { Keys } from "@sunshine/shared/requests";
import type { StrategyPage as Data } from "@sunshine/shared/views";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { z } from "zod";
import { queries, useOwner } from "@/api";
import { useAsk } from "@/parts/confirm";
import { KeyPicker, NO_KEYS, useUsable } from "@/parts/keys";
import { Empty, Failed, Group, Loading, Meta, OrderRow, Page, Pills, row } from "@/parts/page";
import { StrategyUI } from "@/parts/strategy-ui";
import { ago, KINDS, money, tone } from "@/words";

export const Route = createFileRoute("/strategies/$id")({
  validateSearch: z.object({
    tab: z.enum(["orders", "versions", "logs"]).optional().catch(undefined),
  }),
  component: Strategy,
});

function Strategy() {
  const { id } = Route.useParams();
  const { tab = "page" } = Route.useSearch();
  const go = Route.useNavigate();
  const setTab = (to: string) =>
    void go({
      search: { tab: to === "page" ? undefined : (to as "orders") },
      replace: true,
    });
  const [days, setDays] = useState(30);
  const { data, error } = useQuery({
    ...queries.strategy(id, days),
    placeholderData: keepPreviousData,
  });
  const owner = useOwner();
  const ask = useAsk();
  const [picked, setKeys] = useState<Keys | null>(null);
  const usable = useUsable(picked ?? NO_KEYS, owner);
  const keys = picked && usable;
  const manifest = data?.manifest?.type === "strategy" ? data.manifest : null;
  const params = data?.strategy?.params;
  const command = useCallback(
    (name: string, value: string | number | null = null) => {
      const param = manifest?.params[name];
      const c = PLATFORM_COMMANDS[name] ?? manifest?.commands[name];
      const what = param?.label ?? c?.label ?? name;
      ask({
        title: param
          ? `${what}：${params?.[name] ?? "—"}${param.unit} → ${value}${param.unit}？`
          : `${manifest?.name ?? id}：${what}？`,
        text: param
          ? manifest?.trades
            ? "生效后，按旧参数提的、还没签名的单会作废。"
            : undefined
          : c?.text,
        button: "确定",
        danger: c?.danger,
        wish: { kind: "command", target: id, name, value },
        done: `${what}：已生效`,
      });
    },
    [ask, id, manifest, params],
  );
  if (error && !data) return <Failed error={error} />;
  if (!data || !manifest) return <Loading crumbs={[{ text: "总览", to: "/" }, { text: id }]} />;
  const s = data.strategy;
  const tabs: [string, string][] = [
    ["page", "看板"],
    ["orders", "订单"],
    ["versions", "历史"],
    ...(owner ? [["logs", "日志"] as [string, string]] : []),
  ];
  return (
    <Page
      crumbs={[{ text: "总览", to: "/" }, { text: manifest.name }]}
      tabs={<Pills value={tab} set={setTab} items={tabs} />}
      right={
        owner &&
        s && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="ghost" size="sm" className="shrink-0 text-muted-foreground" />
              }
            >
              管理
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuGroup>
                {s.trades && (
                  <DropdownMenuItem
                    onClick={() => command(s.opens === "paused" ? "resume_open" : "pause_open")}
                  >
                    {s.opens === "paused" ? "恢复开仓" : "暂停开仓"}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => setKeys(s.keys)}>更换密钥</DropdownMenuItem>
                {s.state === "off" ? (
                  <DropdownMenuItem onClick={() => command("start")}>重新上线</DropdownMenuItem>
                ) : (
                  <DropdownMenuItem variant="destructive" onClick={() => command("take_off")}>
                    下线
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )
      }
    >
      {s && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3 text-sm md:px-6">
          <span className="flex items-center gap-2">
            <Mark state={s.state} />
            {label("strategy_run", s.state)}
          </span>
          {s.state === "running" && <Badge variant="outline">{s.own_label}</Badge>}
          {s.state === "running" && s.health === "failing" && (
            <Badge variant="destructive">{label("strategy_health", s.health)}</Badge>
          )}
          {s.opens === "paused" && <Badge variant="outline">已暂停开仓</Badge>}
          <Meta>{KINDS[s.kind]}</Meta>
          <Meta>v{s.version.split("@")[1]}</Meta>
          <Meta className="ml-auto">{ago(s.updated_at)}更新</Meta>
        </div>
      )}
      {s && s.state !== "off" && s.trouble && (
        <div
          role="status"
          className="flex items-center gap-3 border-b bg-destructive/10 px-4 py-2 text-sm text-destructive md:px-6"
        >
          <span className="flex-1">{s.trouble}，现在不能下单</span>
          {owner && (
            <Button variant="outline" size="sm" onClick={() => setKeys(s.keys)}>
              更换密钥
            </Button>
          )}
        </div>
      )}
      {tab === "page" &&
        (s && data.page ? (
          <div className="mx-auto max-w-4xl">
            <StrategyUI
              data={data}
              manifest={manifest}
              command={command}
              readOnly={!owner || s.state === "off"}
              days={days}
              setDays={setDays}
            />
          </div>
        ) : (
          <Empty>还没有上线</Empty>
        ))}
      {tab === "orders" && <Orders id={id} trades={manifest.trades} />}
      {tab === "versions" && <Versions data={data} names={manifest.params} />}
      {tab === "logs" && <Logs id={id} />}
      <Dialog open={keys !== null} onOpenChange={(o) => !o && setKeys(null)}>
        {keys && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>更换密钥</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col">
              <KeyPicker
                venue={manifest.venue}
                trades={manifest.trades}
                value={keys}
                set={setKeys}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setKeys(null)}>
                取消
              </Button>
              <Button
                disabled={manifest.trades && !(keys.trade && keys.read)}
                onClick={() => {
                  setKeys(null);
                  ask({
                    title: `${manifest.name} 换用新密钥？`,
                    text: manifest.trades ? "它提的、还没签名的单会作废。" : undefined,
                    button: "确定",
                    wish: { kind: "set_keys", target: id, keys },
                    done: "已更换密钥",
                  });
                }}
              >
                下一步
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </Page>
  );
}

function Orders({ id, trades }: { id: string; trades: boolean }) {
  const { data } = useQuery(queries.orders(id));
  if (!data) return null;
  if (!data.length) return <Empty>{trades ? "还没有订单" : "这个策略没有下单权限"}</Empty>;
  return data.map((o) => <OrderRow key={o.id} order={o} />);
}

function Versions({
  data,
  names,
}: {
  data: Data;
  names: Record<string, { label: string; unit: string }>;
}) {
  return (
    <>
      {data.versions.map((v) => (
        <Link
          key={v.id}
          to="/versions/$id"
          params={{ id: v.id }}
          className={cn(row, "h-auto min-h-11 py-2.5")}
        >
          <Meta className="w-6">v{v.n}</Meta>
          <Mark state={v.state} />
          <span className="min-w-0 flex-1 truncate font-medium">{v.note}</span>
          <Meta className="hidden md:inline">{v.author}</Meta>
          {v.result !== null && <Meta className={tone(v.result)}>{money(v.result)}</Meta>}
          <Meta>{label("package_version", v.state)}</Meta>
        </Link>
      ))}
      <Group title="改过的参数" count={data.params.length}>
        {data.params.map((p) => (
          <div key={p.at + p.name} className={cn(row, "hover:bg-transparent")}>
            <span>{names[p.name]?.label ?? p.name}</span>
            <span className="text-muted-foreground tabular-nums">
              改成 {String(p.value)}
              {names[p.name]?.unit}
            </span>
            <Meta className="ml-auto">{ago(p.at)}</Meta>
          </div>
        ))}
      </Group>
    </>
  );
}

function Logs({ id }: { id: string }) {
  const { data } = useQuery(queries.logs(id));
  if (!data) return null;
  if (!data.length) return <Empty>还没有日志</Empty>;
  return (
    <ol className="font-mono text-xs">
      {data.map((l, i) => (
        <li key={`${l.at}-${data.length - i}`} className="flex gap-3 border-b px-4 py-2 md:px-6">
          <Meta className="w-20">{ago(l.at)}</Meta>
          <pre
            className={cn(
              "min-w-0 flex-1 break-words whitespace-pre-wrap",
              l.level === "error" && "text-destructive",
            )}
          >
            {l.text}
          </pre>
        </li>
      ))}
    </ol>
  );
}
