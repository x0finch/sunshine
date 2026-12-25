import type { StrategyRecord } from "@sunshine/shared/records";
import { amount, daily, dayOf, decimals } from "@sunshine/shared/funds";
import { cn } from "@sunshine/kit/utils";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { queries } from "@/api";
import { dayBack, hour } from "@/words";

const STEPS = 180;
const SPANS = [7, 30, 60];
const H = 124;
const TOP = 10;
const COINS = [
  ["bg-(--coin-1)", "text-(--coin-1)"],
  ["bg-(--coin-2)", "text-(--coin-2)"],
  ["bg-(--coin-3)", "text-(--coin-3)"],
] as const;
export type Hue = readonly [fill: string, line: string];

/** The coins strategies count in, that of most strategies first, each with its colour. */
export function coinsOf(strategies: StrategyRecord[]): [coin: string, hue: Hue][] {
  const running = strategies.filter((s) => s.funds && s.state !== "off");
  return [...Map.groupBy(running, (s) => s.funds!.coin)]
    .sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b))
    .map(([coin], i) => [coin, COINS[i % COINS.length]!]);
}

/** What a strategy has, and each of the days before it. */
export function useDays(): (s: StrategyRecord, span: number) => ReturnType<typeof daily> {
  const { data } = useQuery(queries.funds);
  return (s, span) =>
    daily(data?.[s.id], s.state === "off" ? null : (s.funds?.now ?? null), dayOf(new Date()), span);
}

/** Every coin in a height of its own: they cannot be compared, and what was put in would flatten them. */
export const rise = (list: number[]): number[] => {
  const low = Math.min(...list);
  const high = Math.max(...list);
  return list.map((v) => (high === low ? 0.5 : 0.1 + (0.9 * (v - low)) / (high - low)));
};

/** Areas over the days, the picker lying on them. `back` is the day pointed at, counted from today. */
export function Areas(p: {
  lines: { hue: Hue; part: number[] }[];
  label: string;
  span: number;
  setSpan: (n: number) => void;
  back: number | null;
  setBack: (n: number | null) => void;
}) {
  const box = useRef<SVGSVGElement>(null);
  const days = Math.max(1, ...p.lines.map((l) => l.part.length));
  const last = Math.max(1, days - 1);
  // The youngest may start later than the others: a line ends today, wherever it starts.
  const x = (l: number[], i: number) => (l.length === 1 ? i : ((days - l.length + i) / last) * 100);
  const y = (u: number) => TOP + (1 - u) * (H - TOP);
  const path = (l: number[]) =>
    l.length === 1
      ? `M0 ${y(l[0]!)}L100 ${y(l[0]!)}`
      : l.map((u, i) => `${i ? "L" : "M"}${x(l, i).toFixed(2)} ${y(u).toFixed(1)}`).join("");
  const read = (e: React.PointerEvent) => {
    const b = box.current!.getBoundingClientRect();
    const at = Math.round(((e.clientX - b.left) / b.width) * last);
    p.setBack(days < 2 ? null : last - Math.max(0, Math.min(last, at)));
  };
  const rest = () => p.setBack(null);
  const at = p.back === null ? null : ((last - p.back) / last) * 100;
  return (
    <div className="relative h-[7.75rem] select-none">
      <svg
        ref={box}
        viewBox={`0 0 100 ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${p.label}，${p.span} 天`}
        className="absolute inset-0 size-full touch-pan-y"
        onPointerDown={read}
        onPointerMove={read}
        onPointerUp={(e) => e.pointerType !== "mouse" && rest()}
        onPointerCancel={rest}
        onPointerLeave={rest}
      >
        {p.lines.map(
          (l, i) =>
            l.part.length > 0 && (
              // oxlint-disable-next-line react/no-array-index-key
              <g key={i} className={l.hue[1]}>
                <path
                  d={`${path(l.part)}L100 ${H}L${l.part.length === 1 ? 0 : x(l.part, 0)} ${H}Z`}
                  fill="currentColor"
                  fillOpacity=".2"
                />
                <path
                  d={path(l.part)}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            ),
        )}
      </svg>
      <i aria-hidden className="inset-shade pointer-events-none absolute inset-0" />
      {at !== null && (
        <>
          <i
            className="pointer-events-none absolute top-0.5 bottom-0 w-px bg-title/30"
            style={{ left: `${at}%` }}
          />
          {p.lines.map((l, i) => {
            const u = l.part.at(-1 - p.back!);
            return (
              u !== undefined && (
                <i
                  // oxlint-disable-next-line react/no-array-index-key
                  key={i}
                  className={cn(
                    "pointer-events-none absolute size-2.5 -translate-1/2 rounded-full ring-2 ring-background",
                    l.hue[0],
                  )}
                  style={{ left: `${at}%`, top: `${(y(u) / H) * 100}%` }}
                />
              )
            );
          })}
        </>
      )}
      <div role="group" aria-label="时间范围" className="absolute right-3 bottom-1.5 flex">
        {SPANS.map((n) => (
          <button
            key={n}
            type="button"
            aria-pressed={n === p.span}
            onClick={() => {
              rest();
              p.setSpan(n);
            }}
            className="group/span flex h-9 items-end pl-0.5 outline-none"
          >
            <span className="rounded-full px-2 text-[0.6875rem] leading-5 text-foreground/65 tabular-nums group-focus-visible/span:ring-2 group-focus-visible/span:ring-ring group-active/span:bg-background/60 group-aria-pressed/span:bg-background/60 group-aria-pressed/span:text-foreground">
              {n} 天
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

const Change = ({ n, digits }: { n: number; digits: number }) => {
  const text = amount(n, digits, "+");
  return <span className={text === "0" ? "" : n < 0 ? "text-loss" : "text-gain"}>{text}</span>;
};
/** What there was on a day, and what that day changed. */
const on = ({ list, before }: ReturnType<typeof daily>, back: number) => {
  const now = list.at(-1 - back);
  const past = list.at(-2 - back) ?? before;
  return { now, change: now === undefined || past === null ? null : now - past };
};

/** At the right of a strategy in a list: what it has, and beneath it what today changed. */
export function Held({ s }: { s: StrategyRecord }) {
  const { now, change } = on(useDays()(s, 7), 0);
  if (!s.funds || now === undefined) return null;
  const digits = decimals(now);
  return (
    <span className="shrink-0 text-right tabular-nums">
      <span className="block text-[0.9375rem] leading-6">
        {amount(now, digits)} {s.funds.coin}
      </span>
      {change !== null && (
        <span className="block text-[0.8125rem] leading-5 text-dim">
          <Change n={change} digits={digits} />
        </span>
      )}
    </span>
  );
}

/** The same two figures on the strategy's own page, over how it got there. */
export function FundsOf({ s, hue }: { s: StrategyRecord; hue: Hue }) {
  const [span, setSpan] = useState(30);
  const [back, setBack] = useState<number | null>(null);
  const days = useDays()(s, span);
  const { now, change } = on(days, back ?? 0);
  if (!s.funds) return null;
  if (now === undefined) return <p className="px-5 pt-6 text-sm text-dim">它还没有说有多少资金</p>;
  const digits = decimals(days.list.at(-1)!);
  // One day is no history: a line and its picker would only keep room for what is to come.
  const history = days.list.length > 1;
  return (
    <section aria-label="资金" className="pt-6">
      <div className="px-5 tabular-nums">
        <p className="text-[1.75rem] leading-[1.2] font-semibold tracking-tight text-title">
          {amount(now, digits)}{" "}
          <span className="text-[1.0625rem] font-normal tracking-normal text-muted-foreground">
            {s.funds.coin}
          </span>
        </p>
        <p className="mt-0.5 min-h-5 text-[0.8125rem] leading-5 text-dim">
          {history || change !== null ? dayBack(back ?? 0) : "资金"}{" "}
          {change !== null && <Change n={change} digits={digits} />}
        </p>
      </div>
      {history && (
        <Areas
          lines={[{ hue, part: rise(days.list) }]}
          label="资金历史"
          {...{ span, setSpan, back, setBack }}
        />
      )}
    </section>
  );
}

/** One figure over the hours, drawn like the funds: over it the latest, or the one pointed at. */
export function FigureOf(p: {
  name: string;
  unit: string;
  at: string[];
  value: number[];
  span: number;
  setSpan: (n: number) => void;
  /** What ran at that moment. */
  version: (at: number) => string;
}) {
  const [back, setBack] = useState<number | null>(null);
  const { steps, times } = useMemo(() => {
    const at = p.at.map((t) => Date.parse(t));
    const [first, last] = [at[0]!, at.at(-1)!];
    // Equal steps of time, each with the last figure known by then.
    const n = Math.min(STEPS, Math.round((last - first) / 3_600_000) + 1);
    const times = Array.from(
      { length: n },
      (_, i) => last - ((last - first) * (n - 1 - i)) / Math.max(1, n - 1),
    );
    return {
      times,
      steps: times.map(
        (t) =>
          p.value[
            Math.max(
              0,
              at.findLastIndex((x) => x <= t),
            )
          ]!,
      ),
    };
  }, [p.at, p.value]);
  const time = back === null ? null : times.at(-1 - back);
  const say = (n: number) => `${n}${p.unit}`;
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-3 px-5 tabular-nums">
        <span className="text-[1.0625rem] leading-7 text-title">
          {say(steps.at(-1 - (back ?? 0)) ?? steps.at(-1)!)}
        </span>
        <span className="text-[0.8125rem] text-dim">
          {time === null || time === undefined
            ? `最低 ${say(Math.min(...p.value))}，最高 ${say(Math.max(...p.value))}`
            : `${hour(time)}，${p.version(time)}`}
        </span>
      </div>
      <Areas
        lines={[{ hue: ["bg-info", "text-info"], part: rise(steps) }]}
        label={`${p.name}历史`}
        {...{ span: p.span, setSpan: p.setSpan, back, setBack }}
      />
    </div>
  );
}
