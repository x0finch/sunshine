// A chart a strategy describes: an ECharts option as data. The same check runs where a package is
// submitted and again where it is drawn, once what the strategy reported stands in it.

export const COLOURS = [
  ...["title", "foreground", "muted-foreground", "dim", "faint", "border", "background"],
  ...["info", "coin-2", "coin-3", "gain", "loss", "warning"],
] as const;
export const SERIES = ["line", "bar", "scatter", "candlestick", "heatmap"] as const;
export const PARTS = ["grid", "xAxis", "yAxis", "series", "tooltip", "visualMap"] as const;

/** What would write HTML, reach out of the chart or lead away from the page. */
const NEVER = new Set([
  ...["renderMode", "extraCssText", "appendTo", "appendToBody", "className"],
  ...["link", "sublink", "__proto__"],
]);
const DEEPEST = 12;
const isColour = (key: string): boolean => /color0?$/i.test(key);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class Unfit extends Error {}

/** `live`: nothing is left to fill in. */
function walk(v: unknown, at: string, paint: (name: string) => string, live: boolean): unknown {
  if (at.split(".").length > DEEPEST) throw new Unfit(`${at}: too deep`);
  if (typeof v === "string") {
    if (/^\s*image:/i.test(v)) throw new Unfit(`${at}: no pictures`);
    return v;
  }
  if (Array.isArray(v)) return v.map((x, i) => walk(x, `${at}.${i}`, paint, live));
  if (!isObject(v)) return v;
  if (Object.keys(v).some((k) => k.startsWith("$"))) {
    if (live) throw new Unfit(`${at}: not filled in`);
    return v;
  }
  return Object.fromEntries(
    Object.entries(v).map(([key, x]) => {
      const here = `${at}.${key}`;
      if (NEVER.has(key)) throw new Unfit(`${here}: not allowed`);
      return [key, isColour(key) ? coloured(x, here, paint, live) : walk(x, here, paint, live)];
    }),
  );
}
function coloured(v: unknown, at: string, paint: (name: string) => string, live: boolean): unknown {
  if (Array.isArray(v)) return v.map((x, i) => coloured(x, `${at}.${i}`, paint, live));
  if (v === undefined || (!live && isObject(v) && "$state" in v)) return v;
  if (!(COLOURS as readonly unknown[]).includes(v))
    throw new Unfit(`${at}: a colour is one of ${COLOURS.join(", ")}`);
  return paint(v as string);
}

function read(option: unknown, paint: (name: string) => string, live: boolean) {
  if (!isObject(option)) throw new Unfit("option: not an object");
  for (const key of Object.keys(option))
    if (!(PARTS as readonly string[]).includes(key))
      throw new Unfit(`option.${key}: only ${PARTS.join(", ")}`);
  const { series } = option;
  if (live || Array.isArray(series)) {
    if (!Array.isArray(series)) throw new Unfit("option.series: a list");
    series.forEach((s: unknown, i) => {
      if (!isObject(s) || !(SERIES as readonly unknown[]).includes(s.type))
        throw new Unfit(`option.series.${i}.type: one of ${SERIES.join(", ")}`);
    });
  }
  return walk(option, "option", paint, live) as Record<string, unknown>;
}

/** What is wrong with it as it stands in a page, or null. What is only filled in later is left. */
export function chartProblem(option: unknown): string | null {
  if (isObject(option) && "$state" in option) return null;
  try {
    read(option, (name) => name, false);
    return null;
  } catch (e) {
    if (e instanceof Unfit) return e.message;
    throw e;
  }
}

/** The option to draw, its colours painted. Raises Unfit. */
export const painted = (
  option: unknown,
  paint: (name: string) => string,
): Record<string, unknown> => read(option, paint, true);
