// What an agent submits: a strategy or a venue, as three small files. The same rules run where
// a package is submitted and in the engine, which takes nobody's word for it.
import { z } from "zod";

const slug = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/, "小写字母、数字和连字符，3 到 40 个字符");
const key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const text = z.string().min(1).max(200);
const https = z.string().regex(/^https:\/\/[a-z0-9.-]+$/);
const scalar = z.union([z.number(), z.string().max(80)]);

export const Param = z.strictObject({
  label: text,
  unit: z.string().max(12).default(""),
  default: scalar,
  options: z.array(scalar).min(2).max(12).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().positive().optional(),
});
export type Param = z.infer<typeof Param>;

export const StrategyManifest = z.strictObject({
  type: z.literal("strategy"),
  id: slug,
  name: z.string().max(40).regex(/\S/, "名字不能是空的"),
  kind: z.enum(["code", "agent", "monitor"]),
  keys: z
    .array(z.enum(["read", "trade"]))
    .max(2)
    .refine((k) => new Set(k).size === k.length, "写重了")
    .describe("What it does with keys: read the account, propose orders, both or neither."),
  venue: slug.describe("The venue package it reads from and trades on."),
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
export const VenueManifest = z.strictObject({
  type: z.literal("venue"),
  id: slug,
  name: z.string().max(40).regex(/\S/, "名字不能是空的"),
  live: https,
  demo: https,
  public: z.array(z.string().regex(/^\//)).max(40).describe("Path prefixes anyone may read."),
  private: z
    .array(z.string().regex(/^\//))
    .max(40)
    .describe("Path prefixes read with the read-only key."),
  identity: z
    .string()
    .regex(/^\//)
    .describe("A private path whose answer says whose key asks and what it may do."),
  orders: z
    .array(z.string().regex(/^\//))
    .max(10)
    .describe("Exact paths a signed order may go to."),
  algorithm: z.enum(["okx-hmac-sha256"]),
  window: z.int().min(5).max(60).describe("Seconds a signed request stays valid."),
});
export const Manifest = z.discriminatedUnion("type", [StrategyManifest, VenueManifest]);
export type Manifest = z.infer<typeof Manifest>;
export type StrategyManifest = z.infer<typeof StrategyManifest>;
export type VenueManifest = z.infer<typeof VenueManifest>;

/** Whether it proposes orders. A version from before `keys` declares none and proposes nothing. */
export const trades = (m: Pick<StrategyManifest, "keys">): boolean =>
  m.keys?.includes("trade") ?? false;

/** Whether it reads the account itself. */
export const reads = (m: Pick<StrategyManifest, "keys">): boolean =>
  m.keys?.includes("read") ?? false;

/** The keys the owner picks for it. An order takes both, whatever the strategy itself reads: the
 * platform looks orders and positions up with the read-only one. */
export const keysOf = (m: Pick<StrategyManifest, "keys">): ("trade" | "read")[] =>
  trades(m) ? ["trade", "read"] : (m.keys ?? []);

/** Commands every strategy has, which the platform itself runs. */
export const PLATFORM_COMMANDS: Record<string, { label: string; danger: boolean }> = {
  pause_open: { label: "暂停开仓", danger: false },
  resume_open: { label: "恢复开仓", danger: false },
  take_off: { label: "下线", danger: true },
  start: { label: "重新上线", danger: false },
};

const value = z.unknown();
const coin = z.string().regex(/^[A-Z0-9]{2,10}$/);
/** What a strategy's page may be built from. A page names these; it never brings code. */
export const COMPONENTS = {
  /** What the strategy has, in its own coin. The overview shows the same figures. */
  Funds: z.strictObject({ metric: key, coin }),
  Stack: z.strictObject({}),
  Row: z.strictObject({}),
  Section: z.strictObject({ title: text }),
  Text: z.strictObject({ text: value }),
  Alert: z.strictObject({ text: value }),
  Metric: z.strictObject({ label: text, value, tone: z.enum(["plain", "sign"]).optional() }),
  Status: z.strictObject({ label: text, value }),
  LineChart: z.strictObject({ metric: key, unit: z.string().max(12).optional() }),
  CandleChart: z.strictObject({ title: text, data: value }),
  Heatmap: z.strictObject({ title: text, x: value, y: value, data: value }),
  Table: z.strictObject({ columns: z.array(text).min(1).max(12), rows: value }),
  Button: z.strictObject({ command: key }),
  Setting: z.strictObject({ param: key }),
} as const;
export type ComponentName = keyof typeof COMPONENTS;
const HOLDS_CHILDREN: ReadonlySet<string> = new Set(["Stack", "Row", "Section"]);

const Element = z.strictObject({
  type: z.string(),
  props: z.record(z.string(), z.unknown()).default({}),
  children: z.array(z.string()).max(60).optional(),
  visible: z.unknown().optional(),
});
export const PageSpec = z.strictObject({
  root: z.string(),
  elements: z.record(z.string(), Element),
});
export type PageSpec = z.infer<typeof PageSpec>;

const where = (path: PropertyKey[]): string =>
  path.length ? `${path.map(String).join(".")}: ` : "";

export function pageProblems(page: PageSpec, m: StrategyManifest): string[] {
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
  if (trades(m) && funds === 0) out.push("ui.json: a strategy that trades shows its Funds");
  return out;
}

export function manifestProblems(m: Manifest): string[] {
  if (m.type === "venue") return [];
  const out: string[] = [];
  const states = Object.keys(m.states.labels);
  const known = (s: string, at: string) =>
    states.includes(s) || out.push(`manifest.json ${at}: no state ${s}`);
  known(m.states.initial, "states.initial");
  for (const t of m.states.transitions)
    for (const s of [...t.from, t.to]) known(s, "states.transitions");
  for (const s of Object.values(m.carries)) known(s, "carries");
  if (m.kind === "monitor" && trades(m)) out.push("manifest.json: a monitor does not trade");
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

export function inRange(p: Param, v: unknown): boolean {
  if (p.options !== undefined) return p.options.includes(v as string | number);
  if (typeof p.default === "string") return typeof v === "string" && v.length <= 80;
  return (
    typeof v === "number" &&
    Number.isFinite(v) &&
    v >= (p.min ?? -Infinity) &&
    v <= (p.max ?? Infinity)
  );
}

export const CODE = { strategy: "strategy.ts", venue: "venue.ts" } as const;
export const MAX_PACKAGE_BYTES = 128 * 1024;

/** The files of a package read and checked; every problem at once, so an agent fixes them in one go. */
export function readPackage(
  files: Record<string, string>,
): { ok: true; manifest: Manifest } | { ok: false; problems: string[] } {
  const no = (...problems: string[]) => ({ ok: false as const, problems });
  if (Object.values(files).reduce((n, f) => n + f.length, 0) > MAX_PACKAGE_BYTES)
    return no("larger than 128 KB");
  const parse = (name: string): unknown => {
    const source = files[name];
    if (source === undefined) throw new Error(`${name} is missing`);
    try {
      return JSON.parse(source);
    } catch (e) {
      throw new Error(`${name}: ${(e as Error).message}`);
    }
  };
  try {
    const m = Manifest.safeParse(parse("manifest.json"));
    if (!m.success)
      return no(...m.error.issues.map((i) => `manifest.json ${where(i.path)}${i.message}`));
    const manifest = m.data;
    const problems = manifestProblems(manifest);
    const code = CODE[manifest.type];
    if (!files[code]?.trim()) problems.push(`${code} is missing`);
    const allowed =
      manifest.type === "strategy" ? [code, "manifest.json", "ui.json"] : [code, "manifest.json"];
    for (const f of Object.keys(files))
      if (!allowed.includes(f)) problems.push(`${f} is not part of a package`);
    if (manifest.type === "strategy") {
      const page = PageSpec.safeParse(parse("ui.json"));
      if (page.success) problems.push(...pageProblems(page.data, manifest));
      else problems.push(...page.error.issues.map((i) => `ui.json ${where(i.path)}${i.message}`));
    }
    return problems.length ? { ok: false, problems } : { ok: true, manifest };
  } catch (e) {
    return no((e as Error).message);
  }
}
