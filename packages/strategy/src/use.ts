// How a strategy is given capabilities: a line of manifest.json's `use` approves one tool, which is then
// there under the capability's name on `ctx`. What there is stands in packages/capabilities, a folder each.
import {
  address,
  MOMENT,
  CAPABILITIES,
  type AnyCapability,
  type AnyTool,
  type CapabilityId,
} from "@sunshine/capabilities/tools";
import { z } from "zod";
import { field, text } from "@sunshine/shared/fields";

type Name = {
  [S in CapabilityId]: `${S}.${keyof (typeof CAPABILITIES)[S]["tools"] & string}`;
}[CapabilityId];
/** Which tool it is does not matter here, so their own types are let go of. */
const toolsOf = (capability: CapabilityId): AnyCapability["tools"] =>
  CAPABILITIES[capability].tools;
const split = (tool: Name) => tool.split(".") as [capability: CapabilityId, name: string];
/** Every tool there is. A strategy names each one it uses; none comes with another. */
const NAMED = (Object.keys(CAPABILITIES) as CapabilityId[]).flatMap((capability) =>
  Object.keys(toolsOf(capability)).map((name) => `${capability}.${name}` as Name),
);
const goesOut = (tool: Name): boolean => {
  const [capability, name] = split(tool);
  return toolsOf(capability)[name]!.annotations.openWorldHint === true;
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
  capability: CapabilityId;
  tool: AnyTool;
  /** Those of its secrets that the engine signs with by itself, and those the owner signs with. */
  auto: string[];
  manual: string[];
  /** Where it is on `ctx`. */
  path: [capability: CapabilityId, name: string];
  line: Line;
}
/** What `ctx` has of them. */
export const granted = (use: Use): Granted[] =>
  use.map((line): Granted => {
    const [capability, name] = split(line.tool);
    const as = "as" in line ? line.as : name;
    const tool = toolsOf(capability)[name]!;
    const { secrets }: AnyCapability = CAPABILITIES[capability];
    const by = (signing: string) => tool.secrets.filter((n) => secrets[n]!.signing === signing);
    const [auto, manual] = [by("auto"), by("manual")];
    return { capability, tool, auto, manual, path: [capability, as], line };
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
  if (new Set(all.filter((g) => g.tool.secrets.length).map((g) => g.capability)).size > 1)
    out.push("use: a strategy has one exchange at most");
  const personal = all.some((g) => g.tool.secrets.length);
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
  const [capability, name] = split(tool);
  return `  ${`"${tool}"`.padEnd(19)} ${toolsOf(capability)[name]!.description}`;
});
/** How an agent is told to ask for them. */
export const USE_GUIDE = `use [{tool, why}]: one line for each tool, which is then there on ctx
${told.join("\n")}`;
