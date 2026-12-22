import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { CandlestickChart, HeatmapChart } from "echarts/charts";
import { GridComponent, TooltipComponent, VisualMapComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
echarts.use([
  CandlestickChart,
  HeatmapChart,
  GridComponent,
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
