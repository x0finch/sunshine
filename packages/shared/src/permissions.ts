// What a package may do, in the owner's words, and what an agent's editor is told of it.
import { granted, type Granted, type Line } from "./services.ts";
import type { Param } from "./fields.ts";
import { kindOf, trades, type Manifest } from "./package.ts";

export interface Permission {
  says: string;
  /** What it is held to: every parameter of an outside address, and which the code fills in. */
  more: string[];
  /** The strategy's own words for why. */
  why: string;
}

function wordsFor(line: Line, title: string): Permission {
  const { why } = line;
  if (!("fixed" in line)) return { says: title, more: [], why };
  const { url, ...given } = line.fixed;
  const more = Object.entries(given).map(([name, value]) => `${name} 固定为 ${value}`);
  if (line.free.length) more.push(`${line.free.join("、")} 由它自己填`);
  return { says: `${title} ${url}`, more, why };
}
export const permissionsOf = (m: Manifest): Permission[] =>
  m.permissions.map((line) => {
    // What the line brings along needs no words of its own.
    const [named] = granted([line]) as [Granted];
    return wordsFor(line, named.spec.title);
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

/** What a service is on `ctx`, in the words of sunshine.d.ts. */
function typeOfService(id: string, all: Granted[]): string {
  const type = id[0]!.toUpperCase() + id.slice(1);
  const outside = all.flatMap(({ line, path }) => {
    if (!("free" in line)) return [];
    const free = line.free.map((name) => JSON.stringify(name)).join(" | ");
    return [`${path[1]}: ${type}Tool${free && `<${free}>`}`];
  });
  if (outside.length) return `{ ${outside.join("; ")} }`;
  const names = all.map((g) => JSON.stringify(g.tool)).join(" | ");
  const trading = all.some((g) => g.spec.secrets.includes("trade"));
  return `Pick<${type}Tools, ${names}>${trading ? " & Trading" : ""}`;
}
/** The types of one package, to stand beside its strategy.ts: what `sunshine` holds follows from the
 * manifest, so a name that is not in it does not compile. They help to write it and guard nothing. */
export function typesOf(m: Manifest): string {
  const owned = Object.fromEntries(
    Object.entries(m.state).flatMap(([name, f]) => (f.edit ? [[name, f as Param]] : [])),
  );
  const byService = Map.groupBy(granted(m.permissions), (g) => g.service);
  const permitted = [...byService].map(([id, all]) => `${id}: ${typeOfService(id, all)};`);
  const actions = [
    "start: {};",
    ...Object.entries(m.actions).map(([name, a]) =>
      a.from ? `${name}: Told;` : `${name}: ${fields(a.input)};`,
    ),
    ...(Object.keys(owned).length ? ["set: { changed: (keyof Owned)[] };"] : []),
    ...(trades(m) ? ["order_ended: { order: EndedOrder };"] : []),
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
  ].join("\n");
  const named = body.match(/\b(EndedOrder|Told|Trading|[A-Z]\w*Tools?)\b/g) ?? [];
  const used = [...new Set(named)].sort((a, b) => a.localeCompare(b));
  return `// Of ${m.id} (${kindOf(m)}), written from its manifest.json. Do not submit this file.
${used.length ? `import type { ${used.join(", ")} } from "sunshine";\n` : ""}
declare module "sunshine" {
${body}
}
`;
}
