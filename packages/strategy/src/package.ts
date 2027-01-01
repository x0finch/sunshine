// What an agent submits: a strategy, as three small files. The same rules run where
// a package is submitted and in the engine, which takes nobody's word for it.
import { SECONDS_IN } from "@sunshine/capabilities/tools";
import { z } from "zod";
import { granted, Use, useProblems } from "./use.ts";
import {
  few,
  field,
  inRange,
  key,
  Param,
  PLATFORM_COMMANDS,
  slug,
  text,
} from "@sunshine/shared/fields";
import { cronProblem } from "./cron.ts";
import { MAX_PAGE_BYTES, webPageProblems } from "./page.ts";

export { SECONDS_IN };
export { inRange, PLATFORM_COMMANDS, type Param } from "@sunshine/shared/fields";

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
type Field = z.infer<typeof Field>;

const Act = z
  .strictObject({
    /** When it comes: a cron expression in UTC, or null for none until the strategy sets one. */
    cron: z
      .string()
      .nullable()
      .superRefine((cron, c) => {
        const problem = cron === null ? null : cronProblem(cron);
        if (problem) c.addIssue({ code: "custom", message: problem });
      })
      .optional(),
    /** What the owner reads for it where its times stand. */
    title: text.optional(),
    /** 刷新 sends it. */
    refresh: z.boolean().default(false),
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
    const kinds = [a.cron, a.every, a.at, a.from].filter((v) => v !== undefined).length;
    if (kinds > 1) no("cron、every、at 和 from 只能写一个");
    if (kinds === 0 && a.label === undefined) no("要写 cron、label 或 from");
    if (a.refresh && a.cron === undefined && a.every === undefined) no("refresh 只给定时的 action");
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

/** The cron that an every of a version of before meant: a whole number of minutes that goes into
 * an hour, or of hours into a day. Null for one no cron can say, such as 30s or 7m. */
export function cronOfEvery(said: string): string | null {
  const seconds = every(said);
  if (seconds % 60 !== 0) return null;
  const minutes = seconds / 60;
  if (minutes < 60)
    return 60 % minutes ? null : minutes === 1 ? "* * * * *" : `*/${minutes} * * * *`;
  const hours = minutes / 60;
  if (hours === 24) return "0 0 * * *";
  if (!Number.isInteger(hours) || 24 % hours) return null;
  return hours === 1 ? "0 * * * *" : `0 */${hours} * * *`;
}
/** When a timed action comes: by a cron expression in UTC, which every and at of versions of before
 * are turned into. Null: not until the strategy sets it. Undefined: it is not timed, or it is an every
 * that no cron can say (see unconvertible). */
export type Schedule = { cron: string } | null;
export function scheduleOf(a: Act): Schedule | undefined {
  if (a.cron !== undefined) return a.cron === null ? null : { cron: a.cron };
  if (a.every !== undefined) {
    const cron = cronOfEvery(a.every);
    return cron === null ? undefined : { cron };
  }
  if (a.at === undefined) return undefined;
  const [hour, minute] = a.at.split(":").map(Number) as [number, number];
  return { cron: `${minute} ${hour} * * *` };
}
/** The actions that come by the clock, and how they first come. */
export const timedOf = (m: Manifest): Record<string, Schedule> =>
  Object.fromEntries(
    Object.entries(m.actions).flatMap(([name, a]) => {
      const schedule = scheduleOf(a);
      return schedule === undefined ? [] : [[name, schedule]];
    }),
  );
/** The every of each action that no cron can say: it no longer comes, and the owner is told. */
export const unconvertible = (m: Manifest): [name: string, every: string][] =>
  Object.entries(m.actions).flatMap(([name, a]) =>
    a.every !== undefined && cronOfEvery(a.every) === null ? [[name, a.every]] : [],
  );
/** The actions whose times the strategy itself may change: those its manifest gives a cron. */
export const settable = (m: Manifest): string[] =>
  Object.keys(m.actions).filter((name) => m.actions[name]!.cron !== undefined);
/** What 刷新 sends: those marked for it, and as before every action with every. */
export const refreshes = (m: Manifest): string[] =>
  Object.keys(m.actions).filter((name) => {
    const a = m.actions[name]!;
    // An every of before refreshes as it always did, if it still comes.
    return a.refresh || (a.every !== undefined && cronOfEvery(a.every) !== null);
  });

/** What a package declares, as it stands in the file. */
export const Manifest = z.strictObject({
  id: slug,
  name: z.string().max(40).regex(/\S/, "名字不能是空的"),
  use: Use,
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
  const nothing = { use: [], state: {}, actions: {} };
  return { readable: false, manifest: { id: String(id), name: String(name || id), ...nothing } };
}
export const manifestIn = (source: unknown): Manifest => writtenIn(source).manifest;

const personalTools = (m: Manifest) => granted(m.use).filter((g) => g.tool.secrets.length);
/** The one capability it has that takes the owner's keys, or null. */
export const keyedBy = (m: Manifest): string | null => personalTools(m)[0]?.capability ?? null;
/** What it stores may hold what the owner has, so nothing it writes itself may go out. */
export const personal = (m: Manifest): boolean => personalTools(m).length > 0;
/** The keys the owner picks for it, by the capability's own names: those its tools take, first the ones
 * the owner signs with. */
export const keysOf = (m: Manifest): string[] => {
  const all = personalTools(m);
  return [...new Set([...all.flatMap((g) => g.manual), ...all.flatMap((g) => g.auto)])];
};
/** Whether it asks the owner to sign anything. */
export const trades = (m: Manifest): boolean => personalTools(m).some((g) => g.manual.length);
/** Whether it reads the account itself, and not only the platform for its orders. */
export const reads = (m: Manifest): boolean => personalTools(m).some((g) => !g.manual.length);
/** Whether its code fills in anything that a stranger reads. */
export const varies = (m: Manifest): boolean =>
  m.use.some((line) => "free" in line && line.free.length > 0);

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

const MOST_ON_OVERVIEW = 3;
function manifestProblems(m: Manifest): string[] {
  const out: string[] = [];
  const taken = [...Object.keys(PLATFORM_COMMANDS), "start", "orderEnded", "set"];
  for (const name of Object.keys(m.actions))
    if (taken.includes(name)) out.push(`manifest.json actions.${name}: the name is taken`);
  if (Object.values(m.state).filter((f) => f.overview).length > MOST_ON_OVERVIEW)
    out.push(`manifest.json state: at most ${MOST_ON_OVERVIEW} fields stand on the overview`);
  out.push(...useProblems(m.use).map((problem) => `manifest.json ${problem}`));
  for (const [name, said] of unconvertible(m))
    out.push(`manifest.json actions.${name}: every "${said}" 换算不成 cron，写成 cron`);
  if (!Object.keys(m.actions).length)
    out.push("manifest.json actions: nothing would ever call the reducer");
  return out;
}

export const CODE = "strategy.ts";
export const PAGE = "page.html";
export const SAMPLES = "samples.json";
export const MAX_PACKAGE_BYTES = 128 * 1024;
const FILES = [CODE, "manifest.json", PAGE, SAMPLES];
/** States its author made up, each under a name: what a reviewer sees the page drawn from before the
 * strategy has run, and for what it rarely comes to. No code reads them. */
const Samples = z
  .array(z.strictObject({ name: z.string().min(1).max(20), state: z.record(z.string(), z.json()) }))
  .max(8);
export type Sample = z.infer<typeof Samples>[number];
/** Those a package brings; none when it has no such file or one that cannot be read. */
export function samplesIn(files: Record<string, string>): Sample[] {
  try {
    return Samples.parse(JSON.parse(files[SAMPLES] ?? "[]"));
  } catch {
    return [];
  }
}
const bytesOf = (s: string): number => new TextEncoder().encode(s).length;

/** The files of a package read and checked; every problem at once, so an agent fixes them in one go. */
export function readPackage(
  files: Record<string, string>,
): { ok: true; manifest: Manifest } | { ok: false; problems: string[] } {
  const no = (...problems: string[]) => ({ ok: false as const, problems });
  const { [PAGE]: page, ...rest } = files;
  if (Object.values(rest).reduce((n, f) => n + bytesOf(f), 0) > MAX_PACKAGE_BYTES)
    return no(`${CODE}, manifest.json and ${SAMPLES} are larger than 128 KB`);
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
    if (files[SAMPLES] !== undefined) {
      const samples = Samples.safeParse(parse(SAMPLES));
      if (!samples.success)
        problems.push(
          `${SAMPLES} is a list of at most 8 of {name, state}, a name of at most 20 characters`,
        );
    }
    if (!page?.trim()) problems.push(`${PAGE} is missing`);
    else problems.push(...webPageProblems(page));
    return problems.length ? { ok: false, problems } : { ok: true, manifest: m.data };
  } catch (e) {
    return no((e as Error).message);
  }
}
