import { Mark } from "@sunshine/kit/mark";
import { label } from "@sunshine/shared/machine";
import {
  buttonsOf,
  paramsOf,
  PLATFORM_COMMANDS,
  trades,
  writtenIn,
} from "@sunshine/strategy/package";
import type { StrategyRecord } from "@sunshine/shared/records";
import { numbered } from "@sunshine/shared/versions";
import type { Board } from "@sunshine/shared/views";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { z } from "zod";
import { queries, useOwner } from "@/api";
import { useAsk, type Ask } from "@/parts/confirm";
import { PAGES, StrategyMenu, type Page } from "@/parts/strategy-menu";
import { Chip, Chips, Failed, Label, Loading, Row, Thing, Tick, Warn } from "@/parts/frame";
import { Button } from "@/parts/controls";
import { GrayRows } from "@/parts/opening";
import { OrderRow } from "@/parts/rows";
import { Sheets } from "@/parts/sheet";
import { OwnPage } from "@/parts/own-page";
import { type Value } from "@/parts/value";
import { isLate } from "@/timetable";
import { ago, isStopped, STANDING, standing } from "@/words";

export const Route = createFileRoute("/strategies/$id")({
  validateSearch: z.object({
    tab: z.enum(PAGES).optional().catch(undefined),
  }),
  loader: ({ context: { client }, params: { id } }) =>
    void client.prefetchQuery(queries.strategy(id)),
  component: Strategy,
});

function Strategy() {
  const { id } = Route.useParams();
  const { tab } = Route.useSearch();
  const { data, error, dataUpdatedAt } = useQuery(queries.strategy(id));
  const board = useQuery(queries.board).data;
  const lastRun = useInfiniteQuery(queries.runs(id)).data?.pages[0]?.runs[0]?.at;
  const owner = useOwner();
  const ask = useAsk();
  const go = useNavigate();
  const source = data?.manifest ?? null;
  const read = useMemo(() => (source ? writtenIn(source) : null), [source]);
  const manifest = read && read.manifest;
  /** The question a button of it asks, or one of the platform's. */
  const asks = useCallback(
    (name: string, given: Record<string, Value> = {}, page = false): Ask => {
      const of = PLATFORM_COMMANDS[name] ? {} : buttonsOf(manifest!)[name]!.input;
      const c = PLATFORM_COMMANDS[name] ?? buttonsOf(manifest!)[name]!;
      const wish = { kind: "command", target: id, name } as const;
      return {
        // The one thing nobody would guess: what it holds stays open.
        title: `${manifest!.name}：${c.label}${name === "takeOff" && trades(manifest!) ? "，持仓不会自动平掉" : ""}？`,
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
      };
    },
    [id, manifest],
  );
  const set = (values: Record<string, Value>) => {
    const of = Object.entries(paramsOf(manifest!)).filter(([k]) => Object.hasOwn(values, k));
    const wish = { kind: "setParams", target: id } as const;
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
  if (!data || !read || !manifest) {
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
  const runs = data.versions.find((v) => v.id === s?.version);
  const late = !!s && isLate(s, dataUpdatedAt, lastRun);
  const to = (which?: Page) =>
    void go({ to: "/strategies/$id", params: { id }, search: { tab: which }, replace: true });
  const readOnly = !owner || !s || ["finishing", "off"].includes(s.state);
  // One that is no longer read says nothing of itself, and may have traded.
  const orders = (trades(manifest) || !read.readable) && (
    <Orders id={id} signed={board?.signed ?? []} />
  );
  return (
    <>
      <Thing of="strategy" title={manifest.name} back="/" onMore={() => to("menu")}>
        {s && (
          <Chips>
            <RunChip s={s} paused={paused} />
            {s.state === "running" && saysOf(s).map((t) => <Chip key={t}>{t}</Chip>)}
            {s.state === "running" && s.health === "failing" && (
              <Chip warn>{label("strategyHealth", s.health)}</Chip>
            )}
            {runs && (
              <Chip dim to={`/versions/${encodeURIComponent(runs.id)}`}>
                {numbered(runs)}
              </Chip>
            )}
            {/* Always there, so that it stands in one place; it warns once it is a day old. */}
            {s.updatedAt && (
              <Chip dim={!late} warn={late}>
                <Tick
                  f={() => `${ago(lastRun && lastRun > s.updatedAt ? lastRun : s.updatedAt)}更新`}
                />
              </Chip>
            )}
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
        {s && read.readable ? (
          <OwnPage
            s={s}
            manifest={manifest}
            readOnly={readOnly}
            covered={tab !== undefined}
            press={(name, input) => ask(asks(name, input, true))}
            set={set}
          >
            {orders}
          </OwnPage>
        ) : (
          <>
            <p className="px-5 pt-6 text-sm text-dim">
              {s ? "它的写法已经不支持了，请换上新写法的版本" : "还没有上线"}
            </p>
            {orders}
          </>
        )}
      </Thing>
      <Sheets>
        {tab !== undefined && (
          <StrategyMenu {...{ id, data, manifest, owner, readOnly, asks, to }} page={tab} />
        )}
      </Sheets>
    </>
  );
}

/** Where it stands, in its own words: what it puts on the overview. */
const saysOf = (s: StrategyRecord): string[] =>
  s.overview.flatMap((o) => (typeof o.value === "string" && o.value ? [o.value] : []));
const pausedNow = (s: StrategyRecord, board: Board | undefined) =>
  s.state === "running" && standing(s, isStopped(board)) === "paused";
const RunChip = ({ s, paused }: { s: StrategyRecord; paused: boolean }) => (
  <Chip live>
    {paused ? (
      <span className="text-warning">{STANDING.paused}</span>
    ) : (
      <>
        <Mark state={s.state} />
        {label("strategyRun", s.state)}
      </>
    )}
  </Chip>
);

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
