// How a strategy is given services: a line of manifest.json's `use` approves one tool, which is then
// there under the service's name on `ctx`. What there is stands in services/, a file each; how the
// engine does it is in its own services/.
import { z } from "zod";
import { address, field, MOMENT, text } from "./fields.ts";
import { SERVICES } from "./services/all.ts";
import type { ServiceSpec, ToolSpec } from "./services/spec.ts";

export { SERVICES };
export type { InputOf, OutputOf, ServiceSpec, ToolSpec } from "./services/spec.ts";

export type ServiceId = keyof typeof SERVICES;
export type Specs = { [K in ServiceId]: (typeof SERVICES)[K] };

type Tool = { [S in ServiceId]: `${S}.${keyof Specs[S]["tools"] & string}` }[ServiceId];
/** Which tool it is does not matter here, so their own types are let go of. */
const toolsOf = (service: ServiceId): Record<string, ToolSpec> => SERVICES[service].tools;
const split = (tool: Tool) => tool.split(".") as [service: ServiceId, name: string];
/** Those that a line may name. */
const NAMED = (Object.keys(SERVICES) as ServiceId[]).flatMap((service) => {
  const all = toolsOf(service);
  const brought = Object.values(all).flatMap((t) => t.brings ?? []);
  return Object.keys(all)
    .filter((name) => !brought.includes(name))
    .map((name) => `${service}.${name}` as Tool);
});
const goesOut = (tool: Tool): boolean => {
  const [service, name] = split(tool);
  return toolsOf(service)[name]!.outside;
};
const INSIDE = NAMED.filter((t) => !goesOut(t));
const OUTSIDE = NAMED.filter(goesOut);

/** A parameter's name as sites have them. */
const word = z.string().regex(/^[\w.[\]-]{1,60}$/);
const fixed = z.union([
  z.number(),
  z
    .string()
    .max(200)
    .refine((v) => !/[{}]/.test(v) || MOMENT.test(v), "只能写 {now} 或 {now-30d} 这样的时间"),
]);
const why = text.describe(
  "Why it needs this, in Chinese; the owner reads it beside the permission",
);
/** One line of `use`. What goes outside has its parameters written down, under a name. */
const Line = z.discriminatedUnion(
  "tool",
  [
    z.strictObject({ tool: z.enum(INSIDE), why }),
    z.strictObject({
      tool: z.enum(OUTSIDE),
      as: field,
      fixed: z.object({ url: address }).catchall(fixed),
      free: z.array(word).max(10).default([]),
      why,
    }),
  ],
  { error: `tool is one of ${NAMED.join(", ")}` },
);
export type Line = z.infer<typeof Line>;
export const Use = z.array(Line).max(30, "最多 30 行");
export type Use = z.output<typeof Use>;

export interface Granted {
  service: ServiceId;
  tool: string;
  spec: ToolSpec;
  /** Those of its secrets that the engine signs with by itself, and those the owner signs with. */
  auto: string[];
  manual: string[];
  /** Where it is on `ctx`. */
  path: [service: ServiceId, name: string];
  line: Line;
}
/** What `ctx` has of them. */
export const granted = (use: Use): Granted[] =>
  use.flatMap((line) => {
    const [service, name] = split(line.tool);
    const all = toolsOf(service);
    return [name, ...(all[name]!.brings ?? [])].map((tool): Granted => {
      const as = "as" in line ? line.as : tool;
      const spec = all[tool]!;
      const { secrets }: ServiceSpec = SERVICES[service];
      const by = (signing: string) => spec.secrets.filter((n) => secrets[n]!.signing === signing);
      const [auto, manual] = [by("auto"), by("manual")];
      return { service, tool, spec, auto, manual, path: [service, as], line };
    });
  });

/** What is wrong with them that no line says by itself. */
export function useProblems(use: Use): string[] {
  const out: string[] = [];
  const all = granted(use);
  const seen = new Set<string>();
  for (const { path } of all) {
    const name = path.join(".");
    if (seen.has(name)) out.push(`use: ctx.${name} is there twice`);
    seen.add(name);
  }
  if (new Set(all.filter((g) => g.spec.secrets.length).map((g) => g.service)).size > 1)
    out.push("use: a strategy has one exchange at most");
  const personal = all.some((g) => g.spec.secrets.length);
  for (const line of use) {
    if (!("fixed" in line)) continue;
    const at = `use ${line.as}`;
    if (line.free.length && personal)
      out.push(
        `${at}: a strategy that sees the account or trades fills in nothing of an outside address; write every parameter in fixed and leave free out`,
      );
    for (const name of Object.keys(line.fixed))
      if (!word.safeParse(name).success) out.push(`${at}: ${name} is no name of a parameter`);
      else if (line.free.includes(name)) out.push(`${at}: ${name} is in fixed and in free`);
    if (line.free.includes("url")) out.push(`${at}: the address itself is always fixed`);
  }
  return out;
}

const told = NAMED.map((tool) => {
  const [service, name] = split(tool);
  return `  ${`"${tool}"`.padEnd(20)}${toolsOf(service)[name]!.guide}`;
});
/** How an agent is told to ask for them. */
export const USE_GUIDE = `use [{tool, why}]: one line for each tool, which is then there on ctx
${told.join("\n")}`;
