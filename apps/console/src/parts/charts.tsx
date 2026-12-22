import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { LineChart, CandlestickChart, HeatmapChart } from "echarts/charts";
import {
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
  VisualMapComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
echarts.use([
  LineChart,
  CandlestickChart,
  HeatmapChart,
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
  VisualMapComponent,
  CanvasRenderer,
]);
/** A theme colour by its name: a chart is drawn on a canvas, where classes do not reach. */
export type Colour = (name: string) => string;
export function Chart({
  make,
  height,
  title,
}: {
  make: (c: Colour) => any;
  height: number;
  title: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!,
      chart = echarts.init(el);
    const draw = () => {
      const css = getComputedStyle(document.documentElement),
        c = (n: string) => css.getPropertyValue("--" + n).trim();
      chart.setOption(
        {
          animation: false,
          textStyle: { fontFamily: css.fontFamily },
          tooltip: {
            trigger: "axis",
            renderMode: "richText",
            backgroundColor: c("popover"),
            borderColor: c("border"),
            textStyle: { color: c("popover-foreground"), fontSize: 12 },
            axisPointer: { lineStyle: { color: c("border") } },
          },
          ...make(c),
        },
        true,
      );
    };
    draw();
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    const mo = new MutationObserver(draw);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-look"] });
    return () => {
      ro.disconnect();
      mo.disconnect();
      chart.dispose();
    };
  }, [make]);
  return <div ref={ref} role="img" aria-label={title} style={{ height }} className="w-full" />;
}
export const axes = (c: Colour, x: string[]) => ({
  grid: { left: 8, right: 8, top: 12, bottom: 4, containLabel: true },
  xAxis: {
    type: "category",
    data: x,
    axisLine: { lineStyle: { color: c("border") } },
    axisTick: { show: false },
    axisLabel: { color: c("muted-foreground"), fontSize: 11, hideOverlap: true },
  },
  yAxis: {
    type: "value",
    scale: true,
    splitLine: { lineStyle: { color: c("border") } },
    axisLabel: { color: c("muted-foreground"), fontSize: 11 },
  },
});
export function Spark({ data, tone }: { data: number[]; tone: string }) {
  const a = Math.min(...data),
    b = Math.max(...data) || 1;
  return (
    <svg viewBox="0 0 64 20" className={"h-5 w-16 " + tone} aria-hidden>
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
        points={data
          .map((v, i) => `${(i / (data.length - 1)) * 64},${18 - ((v - a) / (b - a || 1)) * 16}`)
          .join(" ")}
      />
    </svg>
  );
}
