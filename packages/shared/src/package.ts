// What an agent submits: a strategy, as three small files. The same rules run where
// a package is submitted and in the engine, which takes nobody's word for it.
import { z } from "zod";
import { VENUE_IDS, type VenueId } from "@sunshine/venues/request";
import { methodsOf, Permissions } from "./capabilities.ts";
import {
  few,
  field,
  inRange,
  key,
  Param,
  PLATFORM_COMMANDS,
  SECONDS_IN,
  slug,
  text,
} from "./fields.ts";
import { MAX_PAGE_BYTES, webPageProblems } from "./page.ts";

export { inRange, PLATFORM_COMMANDS, SECONDS_IN, type Param } from "./fields.ts";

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

/** What a package declares, as it stands in the file. */
export const Manifest = z.strictObject({
  id: slug,
  name: z.string().max(40).regex(/\S/, "名字不能是空的"),
  permissions: Permissions,
  state: few(60, z.record(field, Field)).default({}),
  actions: few(30, z.record(key, Act)).default({}),
});
export type Manifest = z.infer<typeof Manifest>;

/** One read from its file. What cannot be read, such as a version of a time with other rules, has its
 * name and may do nothing. */
export function writtenIn(source: unknown): { readable: boolean; manifest: Manifest } {
  const read = Manifest.safeParse(source);
  if (read.success) return { readable: true, manifest: read.data };
  const { id = "", name = "" } = (source ?? {}) as Record<string, unknown>;
  const nothing = { permissions: {}, state: {}, actions: {} };
  return { readable: false, manifest: { id: String(id), name: String(name || id), ...nothing } };
}
export const manifestIn = (source: unknown): Manifest => writtenIn(source).manifest;

/** The one exchange it reads and trades on, or null. */
export const venueOf = (m: Manifest): VenueId | null =>
  VENUE_IDS.find((id) => m.permissions[id] !== undefined) ?? null;
/** Whether it asks the owner to sign anything. */
export const trades = (m: Manifest): boolean =>
  methodsOf(m.permissions).some((x) => x.needsApproval);
/** Whether it reads the account itself. */
export const reads = (m: Manifest): boolean =>
  methodsOf(m.permissions).some((x) => x.reveals && !x.needsApproval);
/** What it stores may hold what the owner has, so nothing it writes itself may go out. */
export const personal = (m: Manifest): boolean => methodsOf(m.permissions).some((x) => x.reveals);
/** Whether its code fills in anything that a stranger reads. */
export const varies = (m: Manifest): boolean =>
  methodsOf(m.permissions).some((x) => x.fills.length > 0);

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
  heard(m).length ? "agent" : trades(m) ? "code" : "monitor";

/** Which figure is all it has, and in which coin: the first of its overview that is counted in a coin
 * and whose history is kept. The platform draws that one over time and adds strategies up by it. */
export function fundsOf(m: Manifest): { metric: string; coin: string } | null {
  const found = Object.entries(m.state).find(
    ([, f]) => f.history && f.overview && /^[A-Z][A-Z0-9]{1,9}$/.test(f.unit),
  );
  return found ? { metric: found[0], coin: found[1].unit } : null;
}

export const MOST_ON_OVERVIEW = 3;
function manifestProblems(m: Manifest): string[] {
  const out: string[] = [];
  const taken = [...Object.keys(PLATFORM_COMMANDS), "order_ended", "set"];
  for (const name of Object.keys(m.actions))
    if (taken.includes(name)) out.push(`manifest.json actions.${name}: the name is taken`);
  if (Object.values(m.state).filter((f) => f.overview).length > MOST_ON_OVERVIEW)
    out.push(`manifest.json state: at most ${MOST_ON_OVERVIEW} fields stand on the overview`);
  if (VENUE_IDS.filter((id) => m.permissions[id] !== undefined).length > 1)
    out.push("manifest.json permissions: a strategy has one exchange at most");
  for (const { path, fills } of methodsOf(m.permissions))
    if (fills.length && personal(m))
      out.push(
        `manifest.json permissions.${path.slice(0, -1).join(".")}: a strategy that sees the account or trades fills in nothing of an outside address; write every parameter in query and leave vary out`,
      );
  for (const [name, site] of Object.entries(m.permissions.web ?? {}))
    for (const v of site.vary)
      if (Object.hasOwn(site.query, v))
        out.push(`manifest.json permissions.web.${name}: ${v} is in query and in vary`);
  if (!Object.keys(m.actions).length)
    out.push("manifest.json actions: nothing would ever call the reducer");
  return out;
}

export const CODE = "strategy.ts";
export const PAGE = "page.html";
export const MAX_PACKAGE_BYTES = 128 * 1024;
const FILES = [CODE, "manifest.json", PAGE];
export const bytesOf = (s: string): number => new TextEncoder().encode(s).length;

/** The files of a package read and checked; every problem at once, so an agent fixes them in one go. */
export function readPackage(
  files: Record<string, string>,
): { ok: true; manifest: Manifest } | { ok: false; problems: string[] } {
  const no = (...problems: string[]) => ({ ok: false as const, problems });
  const { [PAGE]: page, ...rest } = files;
  if (Object.values(rest).reduce((n, f) => n + bytesOf(f), 0) > MAX_PACKAGE_BYTES)
    return no(`${CODE} and manifest.json are larger than 128 KB`);
  if (page !== undefined && bytesOf(page) > MAX_PAGE_BYTES)
    return no(`${PAGE} is larger than 256 KB`);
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
      return no(
        ...m.error.issues.map((i) =>
          i.path.length
            ? `manifest.json ${i.path.map(String).join(".")}: ${i.message}`
            : `manifest.json ${i.message}`,
        ),
      );
    const problems = manifestProblems(m.data);
    if (!files[CODE]?.trim()) problems.push(`${CODE} is missing`);
    for (const f of Object.keys(files))
      if (!FILES.includes(f)) problems.push(`${f} is not part of a package`);
    if (!page?.trim()) problems.push(`${PAGE} is missing`);
    else problems.push(...webPageProblems(page));
    return problems.length ? { ok: false, problems } : { ok: true, manifest: m.data };
  } catch (e) {
    return no((e as Error).message);
  }
}
