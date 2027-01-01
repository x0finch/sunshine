// What a package may do, in the owner's words, and what an agent's editor is told of it.
import { z } from "zod";
import { granted, type Granted, type Line } from "./use.ts";
import type { Param } from "@sunshine/shared/fields";
import { kindOf, settable, trades, type Manifest } from "./package.ts";

export interface Permission {
  says: string;
  /** It does more than read: what the tool itself says, by `readOnlyHint`. */
  changes: boolean;
  /** What it is held to: every parameter of an outside address, and which the code fills in. */
  more: string[];
  /** The strategy's own words for why. */
  why: string;
}

function wordsFor(line: Line, { title, annotations }: Granted["tool"]): Permission {
  const { why } = line;
  const changes = !annotations.readOnlyHint;
  if (!("fixed" in line)) return { says: title, changes, more: [], why };
  const { url, ...given } = line.fixed;
  const more = Object.entries(given).map(([name, value]) => `${name} 固定为 ${value}`);
  if (line.free.length) more.push(`${line.free.join("、")} 由它自己填`);
  return { says: `${title} ${url}`, changes, more, why };
}
export const permissionsOf = (m: Manifest): Permission[] =>
  m.use.map((line) => {
    const [named] = granted([line]) as [Granted];
    return wordsFor(line, named.tool);
  });

const same = (p: Permission): string => JSON.stringify([p.says, p.more]);
/** What it may do that the version before could not. */
export function added(m: Manifest, before: Manifest): Permission[] {
  const had = new Set(permissionsOf(before).map(same));
  return permissionsOf(m).filter((p) => !had.has(same(p)));
}

const typeOf = (p: Param): string =>
  p.options
    ? p.options.map((o) => JSON.stringify(o)).join(" | ")
    : typeof p.default === "string"
      ? "string"
      : "number";
const fields = (of: Record<string, Param>): string =>
  !Object.keys(of).length
    ? "{}"
    : `{ ${Object.entries(of)
        .map(([name, p]) => `${name}: ${typeOf(p)}`)
        .join("; ")} }`;

/** A JSON Schema, as far as a tool's schema comes to one. */
interface Shape {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: Shape[];
  items?: Shape;
  properties?: Record<string, Shape>;
  required?: string[];
  additionalProperties?: Shape | boolean;
}
/** A schema as TypeScript writes it. zod gives the JSON Schema; no library that runs in a Worker writes
 * a type from one, and what a tool takes is little: objects, lists, texts, numbers and choices. */
function written(s: Shape, indent = ""): string {
  const inner = (of: Shape): string => written(of, `${indent}  `);
  if (s.anyOf) return s.anyOf.map(inner).join(" | ");
  if (Array.isArray(s.type)) return s.type.map((type) => written({ ...s, type })).join(" | ");
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.type === "string" || s.type === "boolean" || s.type === "null") return s.type;
  if (s.type === "number" || s.type === "integer") return "number";
  if (s.type === "array") return `${written(s.items ?? {}, indent)}[]`;
  if (s.type !== "object") return "unknown";
  const needed = new Set(s.required);
  const named = Object.entries(s.properties ?? {}).map(
    ([name, of]) => `${name}${needed.has(name) ? "" : "?"}: ${inner(of)}`,
  );
  const more = typeof s.additionalProperties === "object" ? s.additionalProperties : null;
  const fields = more ? [...named, `[name: string]: ${inner(more)}`] : named;
  if (!fields.length) return "{}";
  // One to a line as soon as there are several, as the formatter would have it.
  if (fields.length === 1 && !fields[0]!.includes("\n")) return `{ ${fields[0]} }`;
  return `{${fields.map((field) => `\n${indent}  ${field};`).join("")}\n${indent}}`;
}
const shapeOf = (schema: z.ZodType, io: "input" | "output"): Shape =>
  z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Shape;

/** One approved tool as the code calls it: what its own schemas take and give. A line of an outside
 * address is called with nothing but what it left free. */
function typeOfTool({ line, path, tool }: Granted): string {
  const gives =
    tool.outputSchema instanceof z.ZodVoid
      ? "void"
      : written(shapeOf(tool.outputSchema, "output"), "      ");
  if (!("free" in line))
    return `${path[1]}(input: ${written(shapeOf(tool.inputSchema, "input"), "      ")}): Promise<${gives}>;`;
  const free = line.free.map((name) => JSON.stringify(name)).join(" | ");
  const given = free && `given: Partial<Record<${free}, string | number>>`;
  return `${path[1]}(${given}): Promise<${gives}>;`;
}
/** The types of one package, to stand beside its strategy.ts: what `sunshine` holds follows from the
 * manifest, so a name that is not in it does not compile. They help to write it and guard nothing. */
export function typesOf(m: Manifest): string {
  const owned = Object.fromEntries(
    Object.entries(m.state).flatMap(([name, f]) => (f.edit ? [[name, f as Param]] : [])),
  );
  const byCapability = Map.groupBy(granted(m.use), (g) => g.capability);
  const permitted = [...byCapability].map(
    ([id, all]) => `${id}: {${all.map((g) => `\n      ${typeOfTool(g)}`).join("")}\n    };`,
  );
  const actions = [
    "start: {};",
    ...Object.entries(m.actions).map(([name, a]) =>
      a.from ? `${name}: Told;` : `${name}: ${fields(a.input)};`,
    ),
    ...(Object.keys(owned).length ? ["set: { changed: (keyof Owned)[] };"] : []),
    ...(trades(m) ? ["orderEnded: { order: EndedOrder };"] : []),
  ];
  const block = (name: string, lines: string[]): string =>
    `  interface ${name} {${lines.map((l) => `\n    ${l}`).join("")}${lines.length ? "\n  " : ""}}`;
  const body = [
    block(
      "Owned",
      Object.entries(owned).map(([name, p]) => `${name}: ${typeOf(p)};`),
    ),
    block("Granted", permitted),
    block("Actions", actions),
    ...(settable(m).length
      ? [
          block(
            "Timed",
            settable(m).map((name) => `${name}: {};`),
          ),
        ]
      : []),
  ].join("\n");
  const named = body.match(/\b(EndedOrder|Told)\b/g) ?? [];
  const used = [...new Set(named)].sort((a, b) => a.localeCompare(b));
  return `// Of ${m.id} (${kindOf(m)}), written from its manifest.json. Do not submit this file.
${used.length ? `import type { ${used.join(", ")} } from "sunshine";\n` : ""}
declare module "sunshine" {
${body}
}
`;
}
