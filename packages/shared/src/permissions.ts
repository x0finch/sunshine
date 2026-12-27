// What a package may do, in the owner's words, and what an agent's editor is told of it.
import { granted, type Permission } from "./capabilities.ts";
import { VENUE_IDS } from "@sunshine/venues/request";
import type { Param } from "./fields.ts";
import { kindOf, trades, type Manifest } from "./package.ts";

export type { Permission } from "./capabilities.ts";

export const permissionsOf = (m: Manifest): Permission[] =>
  granted(m.permissions, (of, scope) => of.describe(scope));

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

const NAMED = [
  "EndedOrder",
  ...VENUE_IDS.flatMap((id) =>
    ["Reads", "Trades"].map((of) => id[0]!.toUpperCase() + id.slice(1) + of),
  ),
  ...["Told", "WebSource"],
];
/** The types of one package, to stand beside its strategy.ts: what `sunshine` holds follows from the
 * manifest, so a name that is not in it does not compile. They help to write it and guard nothing. */
export function typesOf(m: Manifest): string {
  const owned = Object.fromEntries(
    Object.entries(m.state).flatMap(([name, f]) => (f.edit ? [[name, f as Param]] : [])),
  );
  const permitted = granted(m.permissions, (of, scope, id) => [`${id}: ${of.types(scope)};`]);
  const actions = [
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
  const used = NAMED.filter((n) => new RegExp(`\\b${n}\\b`).test(body));
  return `// Of ${m.id} (${kindOf(m)}), written from its manifest.json. Do not submit this file.
import type { ${used.join(", ")} } from "sunshine";

declare module "sunshine" {
${body}
}
`;
}
