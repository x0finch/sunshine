// What an agent submits: a strategy, as three small files. The same rules run where
// a package is submitted and in the engine, which takes nobody's word for it.
import { z } from "zod";
import type { VenueId } from "@sunshine/venues/request";
import { address, inRange, key, Param, PLATFORM_COMMANDS, text } from "./fields.ts";
import { OldManifest, oldManifestProblems, oldPageProblems, where, type PageSpec } from "./old.ts";
import { MAX_PAGE_BYTES, webPageProblems } from "./page.ts";

export { inRange, PLATFORM_COMMANDS, type Param } from "./fields.ts";
export { OldManifest, type PageSpec } from "./old.ts";

const field = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/, "小写字母开头，字母、数字和下划线");
/** A query's name as sites have them. */
const word = z.string().regex(/^[\w.[\]-]{1,60}$/);
export const SECONDS_IN = { s: 1, m: 60, h: 3600, d: 86_400 } as const;
/** A time the engine fills in, in milliseconds as most sites want it: {now} or {now-30d}. */
export const MOMENT = /^\{now(?:-(\d{1,6})([smhd]))?\}$/;

const ACCESS = ["market", "account", "trade"] as const;
export type Access = (typeof ACCESS)[number];
const why = text.describe(
  "Why it needs this, in Chinese; the owner reads it beside the permission",
);
const Exchange = z.strictObject({
  access: z
    .array(z.enum(ACCESS))
    .min(1)
    .refine((a) => new Set(a).size === a.length, "写重了"),
  why,
});
const Site = z.strictObject({
  url: address,
  query: z
    .record(
      word,
      z.union([
        z.number(),
        z
          .string()
          .max(200)
          .refine((v) => !/[{}]/.test(v) || MOMENT.test(v), "只能写 {now} 或 {now-30d} 这样的时间"),
      ]),
    )
    .default({}),
  vary: z.array(word).max(10).default([]),
  why,
});

const Field = z
  .strictObject({
    label: text,
    unit: z.string().max(12).default(""),
    edit: z.literal("owner").optional(),
    history: z.boolean().default(false),
    overview: z.boolean().default(false),
    default: Param.shape.default.optional(),
    options: Param.shape.options,
    min: Param.shape.min,
    max: Param.shape.max,
    step: Param.shape.step,
  })
  .superRefine((f, c) => {
    const no = (message: string): void => c.addIssue({ code: "custom", message });
    if (f.edit) {
      if (f.default === undefined) no("管理员能改的字段要有 default");
      else if (!inRange(f as Param, f.default)) no("default 不在范围里");
      if (f.history) no("管理员能改的字段不记历史");
    } else if ([f.default, f.options, f.min, f.max, f.step].some((v) => v !== undefined))
      no('default、options、min、max 和 step 只给 edit: "owner" 的字段');
  });
export type Field = z.infer<typeof Field>;

const Act = z
  .strictObject({
    every: z
      .string()
      .regex(/^[1-9]\d{0,4}[smh]$/, "写成 30s、1m 或 6h")
      .refine((e) => every(e) <= SECONDS_IN.d, "最长一天")
      .optional(),
    at: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "写成 09:00，UTC 时间")
      .optional(),
    label: text.optional(),
    danger: z.boolean().default(false),
    input: z.record(field, Param).default({}),
    from: z.literal("agent").optional(),
  })
  .superRefine((a, c) => {
    const no = (message: string): void => c.addIssue({ code: "custom", message });
    const kinds = [a.every, a.at, a.from].filter((v) => v !== undefined).length;
    if (kinds > 1) no("every、at 和 from 只能写一个");
    if (kinds === 0 && a.label === undefined) no("要写 every、at、label 或 from");
    if (a.from && a.label !== undefined) no("agent 发的 action 不能同时是按钮");
    const input = Object.entries(a.input);
    if (a.label === undefined && (a.danger || input.length)) no("只有按钮有 danger 和 input");
    if (kinds > 0 && input.length) no("定时的 action 没有 input");
    for (const [name, p] of input) {
      if (name === "type") no("input 不能叫 type");
      if (!inRange(p, p.default)) no(`input ${name} 的 default 不在范围里`);
    }
  });
export type Act = z.infer<typeof Act>;
/** The seconds in "30s", "1m" or "6h". */
export const every = (said: string): number =>
  Number(said.slice(0, -1)) * SECONDS_IN[said.at(-1) as keyof typeof SECONDS_IN];

const few = <T>(most: number, r: z.ZodType<T>) =>
  r.refine((v) => Object.keys(v as object).length <= most, `最多 ${most} 个`);
export const NewManifest = z.strictObject({
  id: OldManifest.shape.id,
  name: OldManifest.shape.name,
  permissions: z.strictObject({
    okx: Exchange.optional(),
    web: few(20, z.record(field, Site)).default({}),
  }),
  state: few(60, z.record(field, Field)).default({}),
  actions: few(30, z.record(key, Act)).default({}),
});
export type NewManifest = z.infer<typeof NewManifest>;
/** As it stands in the file, in either form. */
export type AnyManifest = NewManifest | OldManifest;

type Declared = Omit<NewManifest, "permissions"> & {
  permissions: {
    /** The one exchange it reads and trades on, or null. */
    venue: VenueId | null;
    access: Access[];
    why: string;
    /** `vary` is null where the code may fill in what it likes, as the older form could. */
    web: Record<string, Omit<z.infer<typeof Site>, "vary"> & { vary: string[] | null }>;
  };
};
/** What a package declares, whichever form it was written in. */
export interface Manifest extends Declared {
  /** The older form itself, for what only it has; null for a reducer. */
  old: OldManifest | null;
}

/** One reading of both forms, so that nothing beyond it asks which a package is. */
export function declared(m: AnyManifest): Manifest {
  if (!("type" in m)) {
    const { okx, web } = m.permissions;
    const venue = okx ? ("okx" as const) : null;
    return {
      ...m,
      permissions: { venue, access: okx?.access ?? [], why: okx?.why ?? "", web },
      old: null,
    };
  }
  // A version from before `keys` declares none and proposes nothing.
  const keys = m.keys ?? [];
  const open = m.venue === "public";
  const access: Access[] = open
    ? []
    : ["market", ...(keys.includes("read") ? (["account"] as const) : [])];
  if (keys.includes("trade")) access.push("trade");
  const plain = { history: false, overview: false };
  return {
    id: m.id,
    name: m.name,
    permissions: {
      venue: m.venue === "public" ? null : m.venue,
      access,
      why: "",
      web: Object.fromEntries(
        (open ? m.urls : []).map((url) => [url, { url, query: {}, vary: null, why: "" }]),
      ),
    },
    state: Object.fromEntries(
      Object.entries(m.params).map(([name, p]) => [name, { ...plain, ...p, edit: "owner" }]),
    ),
    actions: Object.fromEntries(
      Object.entries(m.commands).map(([name, c]) => [name, { ...c, input: {} }]),
    ),
    old: m,
  };
}

/** The same of one as its file has it, where what is left out is not filled in yet. */
export const manifestIn = (source: unknown): Manifest =>
  declared(
    typeof source === "object" && source !== null && "type" in source
      ? OldManifest.parse(source)
      : NewManifest.parse(source),
  );

/** Whether it proposes orders. */
export const trades = (m: Manifest): boolean => m.permissions.access.includes("trade");
/** Whether it reads the account itself. */
export const reads = (m: Manifest): boolean => m.permissions.access.includes("account");
/** What it stores may hold what the owner has, so nothing it writes itself may go out. */
export const personal = (m: Manifest): boolean => trades(m) || reads(m);
/** Whether its code fills in anything of an outside address. */
export const varies = (m: Manifest): boolean =>
  Object.values(m.permissions.web).some((s) => s.vary === null || s.vary.length > 0);

/** The keys the owner picks for it. An order takes both, whatever the strategy itself reads: the
 * platform looks orders and positions up with the read-only one. */
export const keysOf = (m: Manifest): ("trade" | "read")[] =>
  trades(m) ? ["trade", "read"] : reads(m) ? ["read"] : [];

const pick = <T, U>(of: Record<string, T>, take: (v: T) => U | null): Record<string, U> =>
  Object.fromEntries(
    Object.entries(of).flatMap(([name, v]) => {
      const taken = take(v);
      return taken === null ? [] : [[name, taken]];
    }),
  );
/** The fields of its state that the owner alone changes. */
export const paramsOf = (m: Manifest): Record<string, Param> =>
  pick(m.state, (f) => (f.edit ? (f as Param) : null));
export type Button = Pick<Act, "danger" | "input"> & { label: string };
export const buttonsOf = (m: Manifest): Record<string, Button> =>
  pick(m.actions, (a) =>
    a.label === undefined ? null : { label: a.label, danger: a.danger, input: a.input },
  );
/** The actions an agent may send it. */
export const heard = (m: Manifest): string[] =>
  Object.keys(m.actions).filter((name) => m.actions[name]!.from === "agent");
/** What it is, in one word: who decides, or that nobody trades. */
export const kindOf = (m: Manifest): "code" | "agent" | "monitor" =>
  m.old?.kind ?? (heard(m).length ? "agent" : trades(m) ? "code" : "monitor");

/** Which figure is all it has, and in which coin: the first of its overview that is counted in a coin
 * and whose history is kept. The platform draws that one over time and adds strategies up by it. */
export function fundsOf(
  m: Manifest,
  page: PageSpec | null,
): { metric: string; coin: string } | null {
  if (m.old) {
    const props = Object.values(page?.elements ?? {}).find((e) => e.type === "Funds")?.props;
    return props ? { metric: props.metric as string, coin: props.coin as string } : null;
  }
  const found = Object.entries(m.state).find(
    ([, f]) => f.history && f.overview && /^[A-Z][A-Z0-9]{1,9}$/.test(f.unit),
  );
  return found ? { metric: found[0], coin: found[1].unit } : null;
}

export const MOST_ON_OVERVIEW = 3;
function manifestProblems(m: NewManifest): string[] {
  const out: string[] = [];
  const d = declared(m);
  const taken = [...Object.keys(PLATFORM_COMMANDS), "order_ended", "set"];
  for (const name of Object.keys(m.actions))
    if (taken.includes(name)) out.push(`manifest.json actions.${name}: the name is taken`);
  if (Object.values(m.state).filter((f) => f.overview).length > MOST_ON_OVERVIEW)
    out.push(`manifest.json state: at most ${MOST_ON_OVERVIEW} fields stand on the overview`);
  for (const [name, site] of Object.entries(m.permissions.web)) {
    if (personal(d) && site.vary.length)
      out.push(
        `manifest.json permissions.web.${name}: a strategy that sees the account or trades fills in nothing of an outside address; write every parameter in query and leave vary out`,
      );
    for (const v of site.vary)
      if (Object.hasOwn(site.query, v))
        out.push(`manifest.json permissions.web.${name}: ${v} is in query and in vary`);
  }
  if (!Object.keys(m.actions).length)
    out.push("manifest.json actions: nothing would ever call the reducer");
  return out;
}

export const CODE = "strategy.ts";
export const PAGE = "page.html";
export const MAX_PACKAGE_BYTES = 128 * 1024;
const FILES = [CODE, "manifest.json", PAGE];
const OLD_FILES = [CODE, "manifest.json", "ui.json"];
export const bytesOf = (s: string): number => new TextEncoder().encode(s).length;

/** The files of a package read and checked; every problem at once, so an agent fixes them in one go.
 * One of the older form is read only where it was approved long ago, never where it comes in. */
export function readPackage(
  files: Record<string, string>,
  { old = false } = {},
): { ok: true; manifest: AnyManifest } | { ok: false; problems: string[] } {
  const no = (...problems: string[]) => ({ ok: false as const, problems });
  const { [PAGE]: page, ...rest } = files;
  if (Object.values(rest).reduce((n, f) => n + bytesOf(f), 0) > MAX_PACKAGE_BYTES)
    return no(`${CODE} and manifest.json are larger than 128 KB`);
  if (page !== undefined && bytesOf(page) > MAX_PAGE_BYTES)
    return no(`${PAGE} is larger than 512 KB`);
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
    const source = parse("manifest.json");
    const older = typeof source === "object" && source !== null && "type" in source;
    if (older && !old)
      return no(
        `this is the older form, with ui.json and a tick; a new version exports a reducer and brings ${PAGE}. Call guide`,
      );
    const m = (older ? OldManifest : NewManifest).safeParse(source);
    if (!m.success)
      return no(...m.error.issues.map((i) => `manifest.json ${where(i.path)}${i.message}`));
    const manifest: AnyManifest = m.data;
    const problems =
      "type" in manifest ? oldManifestProblems(manifest) : manifestProblems(manifest);
    if (!files[CODE]?.trim()) problems.push(`${CODE} is missing`);
    for (const f of Object.keys(files))
      if (!(older ? OLD_FILES : FILES).includes(f)) problems.push(`${f} is not part of a package`);
    if ("type" in manifest) problems.push(...oldPageProblems(parse("ui.json"), manifest));
    else if (!page?.trim()) problems.push(`${PAGE} is missing`);
    else problems.push(...webPageProblems(page));
    return problems.length ? { ok: false, problems } : { ok: true, manifest };
  } catch (e) {
    return no((e as Error).message);
  }
}
