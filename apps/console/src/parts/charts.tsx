import { useEffect, useRef, useState } from "react";
import { painted, Unfit } from "@sunshine/shared/chart";
import { cn } from "@sunshine/kit/utils";
import { Running } from "@/machine";
import * as echarts from "echarts/core";
import { BarChart, CandlestickChart, HeatmapChart, LineChart, ScatterChart } from "echarts/charts";
import {
  GridComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
  VisualMapComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
echarts.use([
  BarChart,
  CandlestickChart,
  HeatmapChart,
  LineChart,
  ScatterChart,
  GridComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
  VisualMapComponent,
  CanvasRenderer,
]);
/** A theme colour by its name: a chart is drawn on a canvas, where classes do not reach. */
export type Colour = (name: string) => string;
const tip = (c: Colour) => ({
  trigger: "axis",
  renderMode: "richText",
  backgroundColor: c("popover"),
  borderColor: c("border"),
  textStyle: { color: c("popover-foreground"), fontSize: 12 },
  axisPointer: { lineStyle: { color: c("border") } },
});
export function Chart({
  make,
  height,
  title,
  held = false,
}: {
  make: (c: Colour) => any;
  height: number;
  title: string;
  /** Read by a finger held on it, so that a swipe over it scrolls the page. */
  held?: boolean;
}) {
  const [unfit, setUnfit] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!,
      chart = echarts.init(el);
    const paint = () => {
      const css = getComputedStyle(document.documentElement),
        c = (n: string) => css.getPropertyValue("--" + n).trim();
      chart.setOption(
        {
          animation: false,
          textStyle: { fontFamily: css.fontFamily },
          tooltip: tip(c),
          ...make(c),
        },
        true,
      );
    };
    // A chart that cannot be drawn must not take the page with it.
    const draw = () => {
      try {
        paint();
        setUnfit(false);
      } catch (e) {
        console.debug(e instanceof Unfit ? e.message : e);
        setUnfit(true);
      }
    };
    draw();
    const letGo = held ? readByFinger(el, chart) : undefined;
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    const mo = new MutationObserver(draw);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-look"] });
    return () => {
      ro.disconnect();
      mo.disconnect();
      letGo?.();
      chart.dispose();
    };
  }, [make, held]);
  return (
    <>
      <div
        ref={ref}
        role="img"
        aria-label={title}
        style={{ height }}
        className={cn("w-full", held && "select-none", unfit && "hidden")}
      />
      {unfit && <p className="px-5 py-1.5 text-[0.9375rem] leading-6 text-dim">这张图画不出来</p>}
    </>
  );
}

const STAYS = 220;
const FAR = 8;
/** ECharts itself would show its tooltip at every touch, a swipe over the chart included. */
function readByFinger(el: HTMLElement, chart: echarts.ECharts): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let from = { x: 0, y: 0 };
  let at = from;
  const m = new Running("chart_touch", {
    wait: () => {
      timer = setTimeout(() => m.send("STAYED"), STAYS);
    },
    forget: () => clearTimeout(timer),
    show: () => {
      const box = el.getBoundingClientRect();
      chart.dispatchAction({ type: "showTip", x: at.x - box.left, y: at.y - box.top });
    },
    hide: () => {
      chart.dispatchAction({ type: "hideTip" });
      // The line across and the points on it are not the tooltip's and would stay.
      chart.dispatchAction({ type: "updateAxisPointer", currTrigger: "leave" });
    },
  });
  const where = (e: TouchEvent) => ({ x: e.touches[0]!.clientX, y: e.touches[0]!.clientY });
  const on: Record<string, (e: TouchEvent) => void> = {
    touchstart: (e) => {
      if (e.touches.length > 1) return m.send("UP");
      from = at = where(e);
      m.send("DOWN");
    },
    touchmove: (e) => {
      at = where(e);
      m.send("MOVED", { far: Math.hypot(at.x - from.x, at.y - from.y) > FAR });
      if (m.state === "reading" && e.cancelable) e.preventDefault();
    },
    touchend: () => m.send("UP"),
    touchcancel: () => m.send("UP"),
  };
  const heard = Object.entries(on).map(([name, does]) => {
    const hear = (e: Event) => {
      e.stopPropagation();
      does(e as TouchEvent);
    };
    // Not passive: a finger that reads must keep the page where it is.
    el.addEventListener(name, hear, { capture: true, passive: false });
    return () => el.removeEventListener(name, hear, { capture: true });
  });
  return () => {
    clearTimeout(timer);
    for (const stop of heard) stop();
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** The chart a strategy described, over what it did not say itself. */
export function described(c: Colour, option: unknown) {
  const { grid, xAxis, yAxis, tooltip, ...rest } = painted(option, c);
  const none = { show: false };
  const axis = {
    ...{ axisLine: none, axisTick: none, splitLine: none },
    axisLabel: { color: c("dim"), fontSize: 11, hideOverlap: true },
  };
  const over = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(over)
      : {
          ...axis,
          ...(isObject(v) && v),
          axisLabel: {
            ...axis.axisLabel,
            ...(isObject(v) && isObject(v.axisLabel) && v.axisLabel),
          },
        };
  return {
    ...rest,
    color: [c("info"), c("coin-2"), c("coin-3")],
    grid: grid ?? { left: 20, right: 20, top: 12, bottom: 24 },
    xAxis: over(xAxis),
    yAxis: over(yAxis),
    tooltip: { ...tip(c), confine: true, ...(isObject(tooltip) && tooltip) },
  };
}
export const axes = (c: Colour, x: string[]) => ({
  grid: { left: 12, right: 12, top: 4, bottom: 4, containLabel: true },
  xAxis: {
    type: "category",
    data: x,
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: c("dim"), fontSize: 11, hideOverlap: true },
  },
  yAxis: {
    type: "value",
    scale: true,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { show: false },
    axisLabel: { color: c("dim"), fontSize: 11 },
  },
});
