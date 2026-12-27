// Packages as they were written before a strategy was a reducer with a page of its own: a class with a
// tick, and a page put together from the platform's components. None is taken any more, but those the
// owner approved keep running and can be gone back to. All of it goes with the last of them.
import { z } from "zod";
import { VENUES, type VenueId } from "@sunshine/venues/request";
import { chartProblem } from "./chart.ts";
import { address, inRange, key, Param, PLATFORM_COMMANDS, scalar, slug, text } from "./fields.ts";

export const OldManifest = z.strictObject({
  type: z.literal("strategy"),
  id: slug,
  name: z.string().max(40).regex(/\S/, "名字不能是空的"),
  kind: z.enum(["code", "agent", "monitor"]),
  keys: z
    .array(z.enum(["read", "trade"]))
    .max(2)
    .refine((k) => new Set(k).size === k.length, "写重了")
    .describe("What it does with keys: read the account, propose orders, both or neither."),
  venue: z
    .enum([...(Object.keys(VENUES) as VenueId[]), "public"])
    .describe("The exchange it reads and trades on, or public to only read the addresses in urls."),
  urls: z
    .array(address)
    .max(20)
    .default([])
    .describe("With the venue public: every address it reads, whole."),
  every: z.int().min(1).max(86_400).describe("Seconds between two calls of tick()."),
  params: z.record(key, Param).default({}),
  commands: z
    .record(key, z.strictObject({ label: text, danger: z.boolean().default(false) }))
    .default({}),
  states: z.strictObject({
    initial: key,
    labels: z.record(key, text),
    transitions: z.array(z.strictObject({ from: z.array(key).min(1), on: key, to: key })),
  }),
  carries: z
    .record(key, key)
    .default({})
    .describe("Which state of this version each state of the version before continues in."),
});
export type OldManifest = z.infer<typeof OldManifest>;

const value = z.unknown();
const coin = z.string().regex(/^[A-Z0-9]{2,10}$/);
/** What a strategy's page may be built from. A page names these; it never brings code. What each
 * says of itself is what an agent reads in the guide. */
export const COMPONENTS = {
  Funds: z
    .strictObject({ metric: key, coin })
    .describe("all the strategy has now and how it went, as the overview shows it"),
  Stack: z.strictObject({}).describe("its children one beneath the other"),
  Row: z
    .strictObject({ justify: z.enum(["start", "center", "end", "between"]).optional() })
    .describe("its children side by side: a few Metrics, or Buttons; from the left unless it says"),
  Section: z.strictObject({ title: text }).describe("a heading and what belongs under it"),
  Text: z.strictObject({ text: value }).describe("a paragraph"),
  Alert: z
    .strictObject({ text: value })
    .describe("a warning the owner must not miss; nothing while its text is empty"),
  Metric: z
    .strictObject({ label: text, value, tone: z.enum(["plain", "sign"]).optional() })
    .describe('one figure under its name; tone "sign" colours a gain or a loss'),
  Status: z
    .strictObject({ label: text, value })
    .describe("a line with a name at the left and a few words at the right"),
  LineChart: z
    .strictObject({ metric: key, unit: z.string().max(12).optional() })
    .describe("a metric over time"),
  CandleChart: z
    .strictObject({ title: text, data: value })
    .describe("prices; data is [[time, open, high, low, close], ...], oldest first"),
  Heatmap: z
    .strictObject({ title: text, x: value, y: value, data: value })
    .describe("a grid of figures; x and y are names, data is [[xIndex, yIndex, value], ...]"),
  Chart: z
    .strictObject({ title: text, option: value, height: z.int().min(80).max(480).optional() })
    .describe("any other chart, as an ECharts option; see below"),
  Table: z
    .strictObject({
      columns: z.array(text).min(1).max(12),
      rows: value,
      tone: z.enum(["plain", "sign"]).optional(),
    })
    .describe(
      'a list; each row is a list of cells, the first and the last stand out, so the last is what counts most and says its unit; tone "sign" colours it as a gain or a loss',
    ),
  Button: z.strictObject({ command: key }).describe("sends a command once the owner confirmed it"),
  Setting: z
    .strictObject({ param: key })
    .describe(
      "a parameter, which the owner changes here; a Section of nothing else stands at the end of the page, under the orders",
    ),
} as const;
export type ComponentName = keyof typeof COMPONENTS;
export const HOLDS_CHILDREN: ReadonlySet<string> = new Set(["Stack", "Row", "Section"]);

/** json-render's condition, less what a page has no use for. json-render takes one it cannot read for
 * no error, and the page would be wrong without a word. */
const compared = z.union([scalar, z.boolean(), z.null()]);
const bound = z.number().optional();
const One = z.strictObject({
  $state: z.string().regex(/^\/(own|opens|(report|params)\/.+)$/, "no such value to look at"),
  ...{ eq: compared.optional(), neq: compared.optional(), not: z.literal(true).optional() },
  ...{ gt: bound, gte: bound, lt: bound, lte: bound },
});
type Visible =
  | boolean
  | z.infer<typeof One>
  | z.infer<typeof One>[]
  | { $and: Visible[] }
  | { $or: Visible[] };
const Visible: z.ZodType<Visible> = z.lazy(() =>
  z.union([
    z.boolean(),
    One,
    z.array(One),
    z.strictObject({ $and: z.array(Visible) }),
    z.strictObject({ $or: z.array(Visible) }),
  ]),
);
const Element = z.strictObject({
  type: z.string(),
  props: z.record(z.string(), z.unknown()).default({}),
  children: z.array(z.string()).max(60).optional(),
  visible: Visible.optional(),
});
export const PageSpec = z.strictObject({
  root: z.string(),
  elements: z.record(z.string(), Element),
});
export type PageSpec = z.infer<typeof PageSpec>;

export const where = (path: PropertyKey[]): string =>
  path.length ? `${path.map(String).join(".")}: ` : "";

function pageProblems(page: PageSpec, m: OldManifest): string[] {
  const out: string[] = [];
  if (Object.keys(page.elements).length > 200) return ["ui.json: more than 200 elements"];
  for (const [id, e] of Object.entries(page.elements)) {
    const shape = COMPONENTS[e.type as ComponentName];
    if (shape === undefined || !Object.hasOwn(COMPONENTS, e.type)) {
      out.push(`ui.json ${id}: no component ${e.type}`);
      continue;
    }
    const props = shape.safeParse(e.props);
    if (!props.success)
      out.push(...props.error.issues.map((i) => `ui.json ${id}: ${where(i.path)}${i.message}`));
    if (e.children?.length && !HOLDS_CHILDREN.has(e.type))
      out.push(`ui.json ${id}: ${e.type} takes no children`);
    const p = e.props as Record<string, string>;
    if (e.type === "Button" && !(p.command! in m.commands) && !(p.command! in PLATFORM_COMMANDS))
      out.push(`ui.json ${id}: command ${p.command} is not declared`);
    if (e.type === "Chart" && props.success) {
      const wrong = chartProblem(e.props.option);
      if (wrong !== null) out.push(`ui.json ${id}: ${wrong}`);
    }
    if (e.type === "Setting" && !(p.param! in m.params))
      out.push(`ui.json ${id}: parameter ${p.param} is not declared`);
  }
  const seen = new Set<string>();
  const walk = (id: string): void => {
    if (seen.has(id)) return void out.push(`ui.json: ${id} is used twice`);
    seen.add(id);
    const e = page.elements[id];
    if (e === undefined) return void out.push(`ui.json: no element ${id}`);
    e.children?.forEach(walk);
  };
  walk(page.root);
  const funds = [...seen].filter((id) => page.elements[id]?.type === "Funds").length;
  if (funds > 1) out.push("ui.json: more than one Funds");
  if (m.keys.includes("trade") && funds === 0)
    out.push("ui.json: a strategy that trades shows its Funds");
  return out;
}

export function oldManifestProblems(m: OldManifest): string[] {
  const out: string[] = [];
  const states = Object.keys(m.states.labels);
  const known = (s: string, at: string) =>
    states.includes(s) || out.push(`manifest.json ${at}: no state ${s}`);
  known(m.states.initial, "states.initial");
  for (const t of m.states.transitions)
    for (const s of [...t.from, t.to]) known(s, "states.transitions");
  for (const s of Object.values(m.carries)) known(s, "carries");
  if (m.kind === "monitor" && m.keys.includes("trade"))
    out.push("manifest.json: a monitor does not trade");
  if (m.venue === "public") {
    if (m.keys.length) out.push("manifest.json: the venue public takes no keys");
    if (!m.urls.length) out.push("manifest.json urls: the venue public reads what is listed here");
  } else if (m.urls.length) out.push("manifest.json urls: only the venue public reads them");
  for (const name of Object.keys(m.commands))
    if (name in PLATFORM_COMMANDS || name in m.params)
      out.push(`manifest.json: command ${name} is taken`);
  for (const name of Object.keys(m.params))
    if (name in PLATFORM_COMMANDS) out.push(`manifest.json: parameter ${name} is taken`);
  for (const [name, p] of Object.entries(m.params))
    if (!inRange(p, p.default))
      out.push(`manifest.json params.${name}: the default is out of range`);
  return out;
}

/** What is wrong with the page; `source` is ui.json, parsed. */
export function oldPageProblems(source: unknown, m: OldManifest): string[] {
  const page = PageSpec.safeParse(source);
  return page.success
    ? pageProblems(page.data, m)
    : page.error.issues.map((i) => `ui.json ${where(i.path)}${i.message}`);
}
