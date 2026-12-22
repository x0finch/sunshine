// A strategy's own page: its ui.json, drawn from the platform's components. The page can name a
// command it declared and nothing more; the platform asks the owner before anything happens.
import { Button } from "@sunshine/kit/button";
import { Slider } from "@sunshine/kit/slider";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@sunshine/kit/table";
import { cn } from "@sunshine/kit/utils";
import {
  COMPONENTS,
  PLATFORM_COMMANDS,
  type ComponentName,
  type PageSpec,
  type Param,
  type StrategyManifest,
} from "@sunshine/shared/package";
import type { StrategyPage } from "@sunshine/shared/views";
import { defineCatalog, type Spec } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { money, tone } from "@/words";
import { axes, Chart, type Colour } from "./charts";

type Command = (name: string, value?: string | number | null) => void;
interface Given {
  data: StrategyPage;
  manifest: StrategyManifest;
  command: Command;
  readOnly: boolean;
  days: number;
  setDays: (days: number) => void;
}
const Context = createContext<Given | null>(null);
const useGiven = () => useContext(Context)!;

type Of<N extends ComponentName> = { props: Record<string, any>; children?: ReactNode; name?: N };
const text = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "—";
  return typeof v === "string" ? v : JSON.stringify(v);
};
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const Quiet = ({ children }: { children: ReactNode }) => (
  <p className="py-6 text-center text-sm text-muted-foreground">{children}</p>
);

const PARTS: Record<ComponentName, (p: Of<ComponentName>) => ReactNode> = {
  Stack: ({ children }) => <div className="flex flex-col">{children}</div>,
  Row: ({ children }) => (
    <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:flex sm:flex-wrap sm:gap-x-10">
      {children}
    </div>
  ),
  Section: ({ props, children }) => (
    <section className="flex flex-col gap-3 border-b px-4 py-4 last:border-b-0 md:px-6">
      <h2 className="text-xs font-medium text-muted-foreground">{props.title}</h2>
      {children}
    </section>
  ),
  Text: ({ props }) => <p className="text-sm leading-6 whitespace-pre-wrap">{text(props.text)}</p>,
  Alert: ({ props }) =>
    props.text ? (
      <p role="status" className="rounded-lg border bg-warning/10 px-3 py-2 text-sm text-warning">
        {text(props.text)}
      </p>
    ) : null,
  Metric: ({ props }) => (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{props.label}</span>
      <span
        className={cn(
          "text-lg font-medium tabular-nums",
          props.tone === "sign" && tone(props.value),
        )}
      >
        {props.tone === "sign" && typeof props.value === "number"
          ? money(props.value)
          : text(props.value)}
      </span>
    </div>
  ),
  Status: ({ props }) => (
    <div className="flex min-h-9 items-center justify-between gap-4 text-sm">
      <span className="text-muted-foreground">{props.label}</span>
      <span>{text(props.value)}</span>
    </div>
  ),
  LineChart: ({ props }) => <Line metric={props.metric} />,
  CandleChart: ({ props }) => <Candles title={props.title} data={list(props.data)} />,
  Heatmap: ({ props }) => (
    <Heat title={props.title} x={list(props.x)} y={list(props.y)} data={list(props.data)} />
  ),
  Table: ({ props }) => <Rows columns={props.columns} rows={list(props.rows)} />,
  Button: ({ props }) => <Press name={props.command} />,
  Setting: ({ props }) => <Setting name={props.param} />,
};

const catalog = defineCatalog(schema, {
  components: Object.fromEntries(
    Object.entries(COMPONENTS).map(([name, props]) => [
      name,
      { props, slots: ["default"], description: name },
    ]),
  ),
  actions: {},
} as never);
const { registry } = defineRegistry(catalog, { components: PARTS } as never);

/** The page for who may press nothing: no button, and no heading over nothing. */
function withoutButtons(page: PageSpec): PageSpec {
  const gone = new Set<string>();
  const empty = (id: string): boolean => {
    const e = page.elements[id];
    const left = (e?.children ?? []).filter((c) => !empty(c));
    const none =
      e?.type === "Button" || (["Section", "Row", "Stack"].includes(e?.type ?? "") && !left.length);
    if (none) gone.add(id);
    return none;
  };
  empty(page.root);
  const elements = Object.fromEntries(
    Object.entries(page.elements).map(([id, e]) => [
      id,
      { ...e, ...(e.children && { children: e.children.filter((c) => !gone.has(c)) }) },
    ]),
  );
  return { ...page, elements };
}

export function StrategyUI(p: Given) {
  const s = p.data.strategy!;
  const state = useMemo(
    () => ({ report: s.report, params: s.params, own: s.own, opens: s.opens }),
    [s.report, s.params, s.own, s.opens],
  );
  const stamp = JSON.stringify(state);
  const { page } = p.data;
  const spec = useMemo(
    () => (p.readOnly ? withoutButtons(page!) : page) as unknown as Spec,
    [page, p.readOnly],
  );
  return (
    <Context value={p}>
      {/* The provider reads its state once, so new figures are a new provider. */}
      <JSONUIProvider key={stamp} registry={registry} initialState={state}>
        <Renderer spec={spec} registry={registry} />
      </JSONUIProvider>
    </Context>
  );
}

function Press({ name }: { name: string }) {
  const { manifest, command, readOnly } = useGiven();
  const c = PLATFORM_COMMANDS[name] ?? manifest.commands[name];
  if (readOnly || !c) return null;
  return (
    <Button
      size="sm"
      className="w-fit"
      variant={c.danger ? "destructive" : "outline"}
      onClick={() => command(name)}
    >
      {c.label}
    </Button>
  );
}

function Setting({ name }: { name: string }) {
  const { data, manifest, command, readOnly } = useGiven();
  const p = manifest.params[name]!;
  const value = data.strategy!.params[name];
  return (
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <span className="text-sm">{p.label}</span>
      {readOnly || (!p.options && (p.min === undefined || p.max === undefined)) ? (
        <span className="text-sm tabular-nums">
          {value}
          {p.unit}
        </span>
      ) : p.options ? (
        <div role="group" aria-label={p.label} className="flex flex-wrap gap-1">
          {p.options.map((o) => (
            <Button
              key={o}
              size="sm"
              variant={o === value ? "secondary" : "ghost"}
              aria-pressed={o === value}
              className="tabular-nums"
              onClick={() => o !== value && command(name, o)}
            >
              {o}
              {p.unit}
            </Button>
          ))}
        </div>
      ) : (
        <Range key={value} p={p} value={Number(value)} set={(v) => command(name, v)} />
      )}
    </div>
  );
}

function Range({ p, value, set }: { p: Param; value: number; set: (v: number) => void }) {
  const [at, setAt] = useState(value);
  return (
    <div className="flex w-full max-w-xs items-center gap-3">
      <Slider
        aria-label={p.label}
        value={[at]}
        min={p.min}
        max={p.max}
        step={p.step ?? 1}
        onValueChange={(v) => setAt(Array.isArray(v) ? v[0] : (v as number))}
      />
      <span className="w-14 shrink-0 text-right text-sm tabular-nums">
        {at}
        {p.unit}
      </span>
      <Button size="sm" variant="outline" disabled={at === value} onClick={() => set(at)}>
        改
      </Button>
    </div>
  );
}

function Rows({ columns, rows }: { columns: string[]; rows: unknown[] }) {
  if (!rows.length) return <Quiet>现在没有</Quiet>;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {columns.map((c, i) => (
            <TableHead key={c} className={i ? "px-1.5! text-right! sm:px-2!" : "pl-0!"}>
              {c}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.slice(0, 100).map((r, k) => (
          // Rows are the strategy's list in its own order and have no id.
          // oxlint-disable-next-line react/no-array-index-key
          <TableRow key={k}>
            {list(r).map((v, i) => (
              // oxlint-disable-next-line react/no-array-index-key
              <TableCell
                key={i}
                className={cn(
                  "tabular-nums",
                  i
                    ? "px-1.5! text-right whitespace-normal! sm:px-2!"
                    : "min-w-24 pl-0! wrap-anywhere whitespace-normal!",
                )}
              >
                {text(v)}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

const day = (at: string | number) => {
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};
const clock = (at: string | number) =>
  `${day(at)} ${new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`;

function Line({ metric }: { metric: string }) {
  const { data, manifest, days, setDays } = useGiven();
  const m = manifest.metrics[metric]!;
  const s = data.metrics[metric];
  const make = useMemo(
    () => (c: Colour) => {
      if (!s) return {};
      const a = axes(c, []);
      const dollars = m.unit === "$";
      const short = Date.parse(s.at.at(-1)!) - Date.parse(s.at[0]!) < 2 * 86_400_000;
      return {
        ...a,
        xAxis: {
          ...a.xAxis,
          type: "time",
          data: undefined,
          axisLabel: {
            ...a.xAxis.axisLabel,
            formatter: (v: number) => (short ? clock(v).split(" ")[1] : day(v)),
          },
        },
        series: [
          {
            type: "line",
            name: m.label,
            data: s.at.map((at, i) => [at, s.value[i]]),
            showSymbol: s.at.length < 3,
            lineStyle: { width: 1.75, color: c("info") },
            itemStyle: { color: c("info") },
            tooltip: { valueFormatter: (v: number) => (dollars ? money(v) : `${v}${m.unit}`) },
            // Where another version took over.
            markLine: {
              silent: true,
              symbol: "none",
              lineStyle: { color: c("muted-foreground"), type: "dashed", width: 1 },
              label: { color: c("muted-foreground"), fontSize: 11 },
              data: data.switches
                .filter((x) => x.at >= s.at[0]! && x.at <= s.at.at(-1)!)
                .map((x) => ({ xAxis: x.at, label: { formatter: `v${x.version.split("@")[1]}` } })),
            },
          },
        ],
      };
    },
    [s, m, data.switches],
  );
  return (
    <div className="flex flex-col gap-2">
      {s ? <Chart make={make} height={200} title={m.label} /> : <Quiet>这段时间没有数据</Quiet>}
      <div role="group" aria-label="时间范围" className="flex justify-end gap-1">
        {[1, 7, 30, 90].map((d) => (
          <Button
            key={d}
            size="xs"
            variant={d === days ? "secondary" : "ghost"}
            aria-pressed={d === days}
            onClick={() => setDays(d)}
          >
            {d} 天
          </Button>
        ))}
      </div>
    </div>
  );
}

function Candles({
  title,
  data,
}: {
  title: string;
  data: [string, number, number, number, number][];
}) {
  const make = useMemo(
    () => (c: Colour) => ({
      ...axes(
        c,
        data.map((d) => day(d[0])),
      ),
      series: [
        {
          type: "candlestick",
          name: title,
          // ECharts wants open, close, low, high.
          data: data.map(([, o, h, l, x]) => [o, x, l, h]),
          tooltip: {
            renderMode: "richText",
            formatter: ({ dataIndex }: { dataIndex: number }) => {
              const [at, o, h, l, x] = data[dataIndex]!;
              return `${day(at)}\n开 ${o}\n高 ${h}\n低 ${l}\n收 ${x}`;
            },
          },
          itemStyle: {
            color: c("gain"),
            color0: c("loss"),
            borderColor: c("gain"),
            borderColor0: c("loss"),
          },
        },
      ],
    }),
    [data, title],
  );
  return data.length ? <Chart make={make} height={220} title={title} /> : <Quiet>还没有数据</Quiet>;
}

function Heat({
  title,
  x,
  y,
  data,
}: {
  title: string;
  x: string[];
  y: string[];
  data: [number, number, number][];
}) {
  const make = useMemo(
    () => (c: Colour) => {
      const a = axes(c, x);
      const values = data.map((d) => d[2]);
      return {
        ...a,
        yAxis: { ...a.yAxis, type: "category", data: y, inverse: true, splitLine: { show: false } },
        tooltip: {
          backgroundColor: c("popover"),
          borderColor: c("border"),
          textStyle: { color: c("popover-foreground"), fontSize: 12 },
          // As text, never as HTML: these words come from the strategy.
          renderMode: "richText",
          formatter: (p: { value: number[] }) =>
            `${y[p.value[1]!]}，${x[p.value[0]!]}：${p.value[2]}`,
        },
        visualMap: {
          show: false,
          min: Math.min(...values),
          max: Math.max(...values),
          inRange: { color: [c("muted"), c("primary")] },
        },
        series: [
          {
            type: "heatmap",
            data,
            label: { show: true, color: c("foreground"), fontSize: 11 },
            itemStyle: { borderColor: c("background"), borderWidth: 2, borderRadius: 4 },
          },
        ],
      };
    },
    [x, y, data],
  );
  return data.length ? <Chart make={make} height={210} title={title} /> : <Quiet>还没有数据</Quiet>;
}
