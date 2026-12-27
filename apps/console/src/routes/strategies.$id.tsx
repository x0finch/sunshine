import { Mark } from "@sunshine/kit/mark";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import {
  buttonsOf,
  manifestIn,
  every,
  paramsOf,
  PLATFORM_COMMANDS,
  trades,
  type Manifest,
} from "@sunshine/shared/package";
import type { StrategyRecord } from "@sunshine/shared/records";
import type { Keys } from "@sunshine/shared/requests";
import type { Board, StrategyPage as Data } from "@sunshine/shared/views";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  CirclePause,
  CirclePlay,
  GitBranch,
  Hand,
  KeyRound,
  Power,
  ScrollText,
  TriangleAlert,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { z } from "zod";
import { queries, useOwner } from "@/api";
import { useAsk } from "@/parts/confirm";
import { Chip, Chips, Failed, Item, Label, Loading, Parts, Row, Thing, Warn } from "@/parts/frame";
import { Button } from "@/parts/controls";
import { GrayRows } from "@/parts/opening";
import { KeyPicker, needed, useUsable } from "@/parts/keys";
import { Moved, OrderRow } from "@/parts/rows";
import { Do, Sheet, Sheets } from "@/parts/sheet";
import { OwnPage } from "@/parts/own-page";
import { StrategyUI } from "@/parts/strategy-ui";
import type { Value } from "@/parts/value";
import { ago, isStopped, STANDING, standing } from "@/words";

/** What its charts show at first. */
const DAYS = 30;
export const Route = createFileRoute("/strategies/$id")({
  validateSearch: z.object({
    tab: z.enum(["versions", "logs", "keys"]).optional().catch(undefined),
  }),
  loader: ({ context: { client }, params: { id } }) => {
    void client.prefetchQuery(queries.strategy(id));
    void client.prefetchQuery(queries.metrics(id, DAYS));
  },
  component: Strategy,
});

function Strategy() {
  const { id } = Route.useParams();
  const { tab } = Route.useSearch();
  const [days, setDays] = useState(DAYS);
  const { data, error, dataUpdatedAt } = useQuery(queries.strategy(id));
  const figures = useQuery({ ...queries.metrics(id, days), placeholderData: keepPreviousData });
  const board = useQuery(queries.board).data;
  const owner = useOwner();
  const ask = useAsk();
  const go = useNavigate();
  const source = data?.manifest ?? null;
  const manifest = useMemo(() => (source ? manifestIn(source) : null), [source]);
  const command = useCallback(
    (name: string, given: Record<string, Value> = {}, page = false) => {
      const of = PLATFORM_COMMANDS[name] ? {} : buttonsOf(manifest!)[name]!.input;
      const c = PLATFORM_COMMANDS[name] ?? buttonsOf(manifest!)[name]!;
      const wish = { kind: "command", target: id, name } as const;
      ask({
        // The one thing nobody would guess: what it holds stays open.
        title: `${manifest!.name}：${c.label}${name === "take_off" && trades(manifest!) ? "，持仓不会自动平掉" : ""}？`,
        button: "确定",
        danger: c.danger,
        wish: { ...wish, value: null },
        ...(Object.keys(of).length > 0 && {
          fill: {
            of,
            values: Object.fromEntries(
              Object.entries(of).map(([k, p]) => [k, given[k] ?? p.default]),
            ),
            into: (value: Record<string, Value>) => ({ ...wish, value }),
          },
        }),
        page,
        done: `${manifest!.name} 已执行“${c.label}”`,
      });
    },
    [ask, id, manifest],
  );
  const change = (name: string, value: Value) => {
    const { label: title, unit } = paramsOf(manifest!)[name]!;
    ask({
      title,
      change: [`${data!.strategy!.params[name]}${unit}`, `${value}${unit}`],
      button: "签名确认",
      wish: { kind: "set_params", target: id, params: { [name]: value } },
      done: `${manifest!.name} 参数已修改`,
    });
  };
  const set = (values: Record<string, Value>) => {
    const of = Object.entries(paramsOf(manifest!)).filter(([k]) => Object.hasOwn(values, k));
    const wish = { kind: "set_params", target: id } as const;
    ask({
      title: `修改 ${manifest!.name} 的参数？`,
      button: "签名确认",
      wish: { ...wish, params: values },
      fill: {
        of: Object.fromEntries(of),
        values,
        was: Object.fromEntries(of.map(([k, p]) => [k, data!.strategy!.params[k] ?? p.default])),
        into: (params) => ({ ...wish, params }),
      },
      page: true,
      done: `${manifest!.name} 参数已修改`,
    });
  };
  if (error && !data) return <Failed error={error} />;
  if (!data || !manifest || figures.isPending) {
    const listed = board?.strategies.find((s) => s.id === id);
    if (!listed) return <Loading title="策略" back="/" />;
    return (
      <>
        <Thing of="strategy" title={listed.name} back="/">
          <Chips>
            <RunChip s={listed} paused={pausedNow(listed, board)} />
          </Chips>
          <GrayRows />
        </Thing>
      </>
    );
  }
  const s = data.strategy;
  const paused = !!s && pausedNow(s, board);
  // Said only once a call or two were missed: while all is well it would always be "just now".
  const late =
    !!s?.updated_at && dataUpdatedAt - Date.parse(s.updated_at) > (2 * beat(manifest) + 60) * 1000;
  const to = (which?: "versions" | "logs" | "keys") =>
    void go({ to: "/strategies/$id", params: { id }, search: { tab: which }, replace: true });
  const close = () => to();
  const readOnly = !owner || !s || s.state === "off";
  const orders = trades(manifest) && <Orders id={id} signed={board?.signed ?? []} />;
  return (
    <>
      <Thing
        of="strategy"
        title={manifest.name}
        back="/"
        more={
          <>
            {owner && s?.trades && s.state !== "off" && (
              <Item
                icon={s.opens === "paused" ? CirclePlay : CirclePause}
                onSelect={() => command(s.opens === "paused" ? "resume_open" : "pause_open")}
              >
                {s.opens === "paused" ? "恢复开仓" : "暂停开仓"}
              </Item>
            )}
            {owner && s && (
              <Item icon={KeyRound} onSelect={() => to("keys")}>
                更换密钥
              </Item>
            )}
            {/* What its own page may hide or leave out is always here. */}
            {!readOnly &&
              Object.entries(manifest.old ? {} : buttonsOf(manifest)).map(([name, b]) => (
                <Item key={name} icon={Hand} danger={b.danger} onSelect={() => command(name)}>
                  {b.label}
                </Item>
              ))}
            <Item icon={GitBranch} onSelect={() => to("versions")}>
              历史版本
            </Item>
            {owner && (
              <Item icon={ScrollText} onSelect={() => to("logs")}>
                日志
              </Item>
            )}
            {owner &&
              s &&
              (s.state === "off" ? (
                <Item icon={Power} onSelect={() => command("start")}>
                  重新上线
                </Item>
              ) : (
                <Item icon={Power} danger onSelect={() => command("take_off")}>
                  下线
                </Item>
              ))}
          </>
        }
      >
        {s && (
          <Chips>
            <RunChip s={s} paused={paused} />
            {s.state === "running" && saysOf(s).map((t) => <Chip key={t}>{t}</Chip>)}
            {s.state === "running" && s.health === "failing" && (
              <Chip warn>{label("strategy_health", s.health)}</Chip>
            )}
            <Chip dim to={`/versions/${encodeURIComponent(s.version)}`}>
              v{s.version.split("@")[1]}
            </Chip>
            {late && <Chip dim>{ago(s.updated_at)}更新</Chip>}
          </Chips>
        )}
        {s && s.state !== "off" && s.trouble && (
          <div className="pt-3">
            <Warn
              bad
              icon={TriangleAlert}
              right={
                owner && (
                  <Button variant="secondary" size="sm" onClick={() => to("keys")}>
                    更换密钥
                  </Button>
                )
              }
            >
              {s.trouble}，现在不能下单
            </Warn>
          </div>
        )}
        {s && !manifest.old ? (
          <OwnPage
            s={s}
            manifest={manifest}
            readOnly={readOnly}
            covered={tab !== undefined}
            press={(name, input) => command(name, input, true)}
            set={set}
            change={change}
          >
            {orders}
          </OwnPage>
        ) : s && data.page && manifest.old ? (
          <StrategyUI
            data={data}
            metrics={figures.data ?? {}}
            manifest={manifest.old}
            command={command}
            change={change}
            readOnly={readOnly}
            days={days}
            setDays={setDays}
          >
            {orders}
          </StrategyUI>
        ) : (
          <>
            <p className="px-5 pt-6 text-sm text-dim">还没有上线</p>
            {orders}
          </>
        )}
      </Thing>
      <Sheets>{tab === "versions" && <Versions data={data} onClose={close} />}</Sheets>
      <Sheets>{tab === "logs" && owner && <Logs id={id} onClose={close} />}</Sheets>
      <Sheets>
        {tab === "keys" && owner && s && <ChangeKeys s={s} manifest={manifest} onClose={close} />}
      </Sheets>
    </>
  );
}

/** The seconds between two of its calls, whatever else calls it. */
const beat = (m: Manifest): number =>
  m.old?.every ??
  Math.min(86_400, ...Object.values(m.actions).flatMap((a) => (a.every ? [every(a.every)] : [])));
/** Where it stands, in its own word: a state of the older form, or what it puts on the overview. */
const saysOf = (s: StrategyRecord): string[] =>
  s.own_label
    ? [s.own_label]
    : s.overview.flatMap((o) => (typeof o.value === "string" && o.value ? [o.value] : []));
const pausedNow = (s: StrategyRecord, board: Board | undefined) =>
  s.state === "running" && standing(s, isStopped(board)) === "paused";
const RunChip = ({ s, paused }: { s: StrategyRecord; paused: boolean }) => (
  <Chip live>
    {paused ? (
      <span className="text-warning">{STANDING.paused}</span>
    ) : (
      <>
        <Mark state={s.state} />
        {label("strategy_run", s.state)}
      </>
    )}
  </Chip>
);

function ChangeKeys(p: { s: StrategyRecord; manifest: Manifest; onClose: () => void }) {
  const { s, manifest } = p;
  const ask = useAsk();
  const [picked, setKeys] = useState<Keys>(s.keys);
  const { keys, missing } = needed(manifest, useUsable(picked, true));
  const same = keys.trade === s.keys.trade && keys.read === s.keys.read;
  return (
    <Sheet
      open
      onClose={p.onClose}
      title="更换密钥"
      foot={
        <Do
          signs
          disabled={same || !!missing}
          onClick={() => {
            p.onClose();
            ask({
              title: "更换密钥",
              button: "更换",
              wish: { kind: "set_keys", target: s.id, keys },
              done: `${s.name} 已更换密钥`,
              asked: true,
            });
          }}
        >
          更换
        </Do>
      }
    >
      <KeyPicker manifest={manifest} value={keys} set={setKeys} />
    </Sheet>
  );
}

const FEW = 5;
function Orders({ id, signed }: { id: string; signed: string[] }) {
  const { data } = useQuery(queries.orders(id));
  const [all, setAll] = useState(false);
  if (!data?.length) return null;
  return (
    <section>
      <Label>订单</Label>
      {data.slice(0, all ? undefined : FEW).map((o) => (
        <OrderRow key={o.id} order={o} signed={signed.includes(o.id)} />
      ))}
      {data.length > FEW && !all && (
        <Row onClick={() => setAll(true)} title={`看全部 ${data.length} 张`} dim />
      )}
    </section>
  );
}

const VERSION_TONE: Record<string, string> = { current: "text-gain", submitted: "text-warning" };
function Versions({ data, onClose }: { data: Data; onClose: () => void }) {
  const params = data.manifest ? paramsOf(manifestIn(data.manifest)) : {};
  const funds = data.strategy?.funds;
  return (
    <Sheet open onClose={onClose} title="历史版本">
      <div className="-mx-6">
        {data.versions.map((v) => (
          <Row
            key={v.id}
            to={`/versions/${encodeURIComponent(v.id)}`}
            dim={!["current", "submitted"].includes(v.state)}
            title={v.note}
            under={
              <Parts>
                <span>第 {v.n} 版</span>
                <span className={VERSION_TONE[v.state]}>{label("package_version", v.state)}</span>
                <span>{v.author}</span>
                {v.result !== null && funds && <Moved n={v.result} funds={funds} />}
              </Parts>
            }
            end={ago(v.created_at)}
          />
        ))}
        {data.params.length > 0 && <Label>改过的参数</Label>}
        {data.params.map((p) => (
          <Row
            key={p.at + p.name}
            title={`${params[p.name]?.label ?? p.name} 改成 ${String(p.value)}${params[p.name]?.unit ?? ""}`}
            under={ago(p.at)}
          />
        ))}
      </div>
    </Sheet>
  );
}

function Logs({ id, onClose }: { id: string; onClose: () => void }) {
  const { data } = useQuery(queries.logs(id));
  return (
    <Sheet open onClose={onClose} title="日志">
      {data?.length === 0 && <p className="text-dim">还没有</p>}
      <ol className="font-mono text-xs leading-5">
        {data?.map((l, i) => (
          <li key={`${l.at}-${data.length - i}`} className="py-2">
            <span className="block font-sans text-faint">{ago(l.at)}</span>
            <pre
              className={cn(
                "wrap-anywhere whitespace-pre-wrap",
                l.level === "error" && "text-destructive",
              )}
            >
              {l.text}
            </pre>
          </li>
        ))}
      </ol>
    </Sheet>
  );
}
