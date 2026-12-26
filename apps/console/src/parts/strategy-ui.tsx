// A strategy's own page: its ui.json, drawn from the platform's components. The page can name a
// command it declared and nothing more; the platform asks the owner before anything happens.
import { Button, Pick } from "@/parts/controls";
import { useColour } from "@/parts/glass";
import { RangeSlider } from "@/glass/controls/RangeSlider";
import { cn } from "@sunshine/kit/utils";
import {
  COMPONENTS,
  HOLDS_CHILDREN,
  PLATFORM_COMMANDS,
  type ComponentName,
  type PageSpec,
  type Param,
  type StrategyManifest,
} from "@sunshine/shared/package";
import type { Metrics, StrategyPage } from "@sunshine/shared/views";
import { createStateStore, defineCatalog, type Spec } from "@json-render/core";
import { type Components, defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { tone } from "@/words";
import { FigureOf, FundsOf } from "./areas";
import { axes, Chart, described, type Colour } from "./charts";
import { Label, Warn } from "./frame";

type Value = string | number;
interface Given {
  data: StrategyPage;
  metrics: Metrics;
  manifest: StrategyManifest;
  command: (name: string) => void;
  change: (param: string, value: Value) => void;
  readOnly: boolean;
  days: number;
  setDays: (days: number) => void;
}
const Context = createContext<Given | null>(null);
const useGiven = () => useContext(Context)!;

const text = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "—";
  return typeof v === "string" ? v : JSON.stringify(v);
};
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const Quiet = ({ children }: { children: ReactNode }) => (
  <p className="px-5 py-1.5 text-[0.9375rem] leading-6 text-dim">{children}</p>
);

const JUSTIFY = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  between: "justify-between",
};

/** A button outside a row starts where the text does. */
const LONE = "[&>button]:mx-5 [&>button]:my-1.5";

type Shapes = typeof COMPONENTS;
const catalog = defineCatalog(schema, {
  components: Object.fromEntries(
    Object.entries(COMPONENTS).map(([name, props]) => [
      name,
      {
        props,
        slots: HOLDS_CHILDREN.has(name) ? ["default"] : [],
        description: props.description,
      },
    ]),
  ) as { [N in ComponentName]: { props: Shapes[N]; slots: string[]; description: string } },
  actions: {},
});
const PARTS: Components<typeof catalog> = {
  Funds: () => <Having />,
  Stack: ({ children }) => <div className={LONE}>{children}</div>,
  Row: ({ props, children }) => (
    <div
      className={cn(
        "flex flex-wrap gap-x-10 gap-y-3 px-5 py-2 [&:has(>button)]:gap-2",
        JUSTIFY[props.justify ?? "start"],
      )}
    >
      {children}
    </div>
  ),
  Section: ({ props, children }) => (
    <section className={LONE}>
      <Label>{props.title}</Label>
      {children}
    </section>
  ),
  Text: ({ props }) => (
    <p className="px-5 py-1.5 text-[0.9375rem] leading-6 whitespace-pre-wrap">{text(props.text)}</p>
  ),
  Alert: ({ props }) =>
    props.text ? (
      <div className="pt-4">
        <Warn>{text(props.text)}</Warn>
      </div>
    ) : null,
  Metric: ({ props }) => (
    <div className="flex flex-col">
      <span className="text-[0.8125rem] text-muted-foreground">{props.label}</span>
      <span
        className={cn(
          "text-[1.0625rem] leading-7 tabular-nums",
          props.tone === "sign" && tone(props.value),
        )}
      >
        {text(props.value)}
      </span>
    </div>
  ),
  // A few words stand at the right; a sentence flows beneath, the whole width its own.
  Status: ({ props }) => (
    <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 px-5 py-1.5 text-[0.9375rem] leading-6">
      <span className="shrink-0 text-muted-foreground">{props.label}</span>
      <span className="wrap-anywhere">{text(props.value)}</span>
    </div>
  ),
  LineChart: ({ props }) => <Line metric={props.metric} unit={props.unit ?? ""} />,
  CandleChart: ({ props }) => <Candles title={props.title} data={list(props.data)} />,
  Heatmap: ({ props }) => (
    <Heat title={props.title} x={list(props.x)} y={list(props.y)} data={list(props.data)} />
  ),
  Chart: ({ props }) => (
    <Described title={props.title} option={props.option} height={props.height ?? 240} />
  ),
  Table: ({ props }) => (
    <Rows columns={props.columns} rows={list(props.rows)} sign={props.tone === "sign"} />
  ),
  Button: ({ props }) => <Press name={props.command} />,
  Setting: ({ props }) => <Setting name={props.param} />,
};

const { registry } = defineRegistry(catalog, { components: PARTS });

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

/** The page in two: what is read, and the sections of nothing but settings, which are changed rarely
 * and would keep what happened out of sight. */
function apart(page: PageSpec): { read: PageSpec; set: PageSpec | null } {
  const root = page.elements[page.root]!;
  const settings = (id: string): boolean => {
    const { type, children = [] } = page.elements[id]!;
    return type === "Section" && children.length > 0 && children.every(isSetting);
  };
  const isSetting = (id: string) => page.elements[id]!.type === "Setting";
  const of = (children: string[]): PageSpec => ({
    ...page,
    elements: { ...page.elements, [page.root]: { ...root, children } },
  });
  const all = root.type === "Stack" ? (root.children ?? []) : [];
  const set = all.filter(settings);
  return set.length
    ? { read: of(all.filter((id) => !set.includes(id))), set: of(set) }
    : { read: page, set: null };
}

/** `children` stand between what is read and what is set. */
export function StrategyUI({ children, ...p }: Given & { children?: ReactNode }) {
  const s = p.data.strategy!;
  const state = useMemo(
    () => ({ report: s.report, params: s.params, own: s.own, opens: s.opens }),
    [s.report, s.params, s.own, s.opens],
  );
  const [store] = useState(() => createStateStore(state));
  useEffect(
    () => store.update(Object.fromEntries(Object.entries(state).map(([k, v]) => [`/${k}`, v]))),
    [store, state],
  );
  const { page } = p.data;
  const { read, set } = useMemo(
    () => apart(p.readOnly ? withoutButtons(page!) : page!),
    [page, p.readOnly],
  );
  return (
    <Context value={p}>
      <JSONUIProvider registry={registry} store={store}>
        <Renderer spec={read as unknown as Spec} registry={registry} />
        {children}
        {set && <Renderer spec={set as unknown as Spec} registry={registry} />}
      </JSONUIProvider>
    </Context>
  );
}

function Having() {
  const { data } = useGiven();
  return <FundsOf s={data.strategy!} hue={["bg-info", "text-info"]} />;
}

function Press({ name }: { name: string }) {
  const { manifest, command, readOnly } = useGiven();
  const c = PLATFORM_COMMANDS[name] ?? manifest.commands[name];
  if (readOnly || !c) return null;
  return (
    <Button variant={c.danger ? "destructive" : "secondary"} onClick={() => command(name)}>
      {c.label}
    </Button>
  );
}

/** A range of few steps is a list as well; one of many is a slider. */
function steps({ min, max, step = 1 }: Param): number[] | null {
  if (min === undefined || max === undefined) return null;
  const n = Math.round((max - min) / step) + 1;
  const digits = String(step).split(".")[1]?.length ?? 0;
  return n > 100 ? null : Array.from({ length: n }, (_, i) => +(min + i * step).toFixed(digits));
}

function Setting({ name }: { name: string }) {
  const { data, manifest, change, readOnly } = useGiven();
  const p = manifest.params[name]!;
  const was = data.strategy!.params[name]!;
  const choices = p.options ?? steps(p);
  const [held, setHeld] = useState<number | null>(null);
  const colour = useColour("primary");
  /** Asked once it is let go, not on the way. */
  const settle = () => {
    if (held !== null && held !== was) change(name, held);
    setHeld(null);
  };
  const fixed = readOnly || (!choices && (p.min === undefined || p.max === undefined));
  return (
    <div className="flex min-h-[3.25rem] items-center justify-between gap-4 py-1.5 pr-4 pl-5 text-[0.9375rem]">
      <span>{p.label}</span>
      {fixed ? (
        <span className="text-muted-foreground tabular-nums">
          {was}
          {p.unit}
        </span>
      ) : choices ? (
        <Pick
          label={p.label}
          value={was}
          items={choices.map((v) => [v, `${v}${p.unit}`] as const)}
          set={(v) => change(name, v)}
        />
      ) : (
        <span className="flex w-44 items-center gap-3">
          <span
            className="min-w-0 flex-1 *:gap-0! [&_label]:sr-only"
            onPointerUp={settle}
            onPointerCancel={() => setHeld(null)}
            onKeyUp={settle}
          >
            <RangeSlider
              label={p.label}
              showValue={false}
              size="sm"
              color={colour}
              value={held ?? Number(was)}
              min={p.min}
              max={p.max}
              step={p.step ?? 1}
              onChange={setHeld}
            />
          </span>
          <span className="w-12 shrink-0 text-right text-sm tabular-nums">
            {held ?? was}
            {p.unit}
          </span>
        </span>
      )}
    </div>
  );
}

/** Each row in two lines: its first cell and its last side by side, the others named beneath. */
function Rows({ columns, rows, sign }: { columns: string[]; rows: unknown[]; sign: boolean }) {
  if (!rows.length) return <Quiet>现在没有</Quiet>;
  return (
    <ul>
      {rows.slice(0, 100).map((r, k) => {
        const cells = list(r).map(text);
        const [first, ...rest] = cells;
        const last = rest.pop();
        // Words at the end are read, figures are compared: the first go beneath, whole.
        const words = columns.length === 2 && (last ?? "").length > 14;
        return (
          // Rows are the strategy's list in its own order and have no id.
          // oxlint-disable-next-line react/no-array-index-key
          <li key={k} className="flex items-baseline gap-4 px-5 py-2.5">
            <span className="min-w-0 flex-1">
              <span className="block text-[0.9375rem] leading-6 wrap-anywhere">{first}</span>
              <span className="block text-[0.8125rem] leading-5 wrap-anywhere text-muted-foreground tabular-nums">
                {words
                  ? last
                  : rest.map((v, i) => (
                      <span key={columns[i + 1]} className="mr-3 inline-block">
                        {columns[i + 1]} {v}
                      </span>
                    ))}
              </span>
            </span>
            {!words && last !== undefined && (
              <span
                className={cn(
                  "max-w-[50%] shrink-0 text-right text-[0.9375rem] leading-6 wrap-anywhere tabular-nums",
                  sign && tone(last),
                )}
              >
                {last}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const day = (at: string | number) => {
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};

function Line({ metric, unit }: { metric: string; unit: string }) {
  const { data, metrics, days, setDays } = useGiven();
  const s = metrics[metric];
  if (!s?.at.length) return <Quiet>还没有数据</Quiet>;
  const version = (at: number) => {
    const from = data.switches.findLast((x) => Date.parse(x.at) <= at) ?? data.switches[0];
    return `v${(from?.version ?? data.strategy!.version).split("@")[1]}`;
  };
  return (
    <FigureOf
      {...{ name: metric, unit, version, at: s.at, value: s.value }}
      span={days}
      setSpan={setDays}
    />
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

function Described(p: { title: string; option: unknown; height: number }) {
  // Filled in anew whenever the page is drawn, and mostly the same: a finger may be on it.
  const said = JSON.stringify(p.option);
  const make = useMemo(() => said && ((c: Colour) => described(c, JSON.parse(said))), [said]);
  return make ? (
    <Chart make={make} height={p.height} title={p.title} held />
  ) : (
    <Quiet>还没有数据</Quiet>
  );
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
          inRange: { color: [c("card"), c("info")] },
        },
        series: [
          {
            type: "heatmap",
            data,
            label: { show: true, color: c("foreground"), fontSize: 11 },
            itemStyle: { borderColor: c("background"), borderWidth: 3, borderRadius: 8 },
          },
        ],
      };
    },
    [x, y, data],
  );
  return data.length ? <Chart make={make} height={210} title={title} /> : <Quiet>还没有数据</Quiet>;
}
