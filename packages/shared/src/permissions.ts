// What a package may do, in the owner's words, and what an agent's editor is told of it.
import { kindOf, type Manifest } from "./package.ts";
import { VENUES } from "@sunshine/venues/request";
import type { Param } from "./fields.ts";

export interface Permission {
  says: string;
  /** What it is held to: every parameter of an outside address, and which the code fills in. */
  more: string[];
  /** The strategy's own words for why. */
  why: string;
}

export function permissionsOf(m: Manifest): Permission[] {
  const { venue, access, why, web } = m.permissions;
  const at = venue === null ? "" : VENUES[venue].name;
  const says = {
    market: `读 ${at} 行情`,
    account: `能看到你在 ${at} 的账户`,
    trade: "能请你签订单",
  };
  return [
    ...access.map((a) => ({ says: says[a], more: [], why })),
    ...Object.values(web).map((s) => ({
      says: `读 ${s.url}`,
      more: [
        ...Object.entries(s.query).map(([k, v]) => `${k} 固定为 ${v}`),
        ...(s.vary === null
          ? ["参数由它自己填"]
          : s.vary.length
            ? [`${s.vary.join("、")} 由它自己填`]
            : []),
      ],
      why: s.why,
    })),
  ];
}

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

const NAMED = ["EndedOrder", "OkxReads", "OkxTrades", "Told", "WebSource"];
/** The types of one package, to stand beside its strategy.ts: what `sunshine` holds follows from the
 * manifest, so a name that is not in it does not compile. They help to write it and guard nothing. */
export function typesOf(m: Manifest): string {
  const owned = Object.fromEntries(
    Object.entries(m.state).flatMap(([name, f]) => (f.edit ? [[name, f as Param]] : [])),
  );
  const { access, web } = m.permissions;
  const trades = access.includes("trade");
  const granted = [
    ...(access.length ? [`okx: ${trades ? "OkxReads & OkxTrades" : "OkxReads"};`] : []),
    ...(Object.keys(web).length
      ? [
          `web: { ${Object.entries(web)
            .map(([name, s]) => {
              const vary = (s.vary ?? []).map((v) => JSON.stringify(v)).join(" | ");
              return `${name}: WebSource${vary && `<${vary}>`}`;
            })
            .join("; ")} };`,
        ]
      : []),
  ];
  const actions = [
    ...Object.entries(m.actions).map(([name, a]) =>
      a.from ? `${name}: Told;` : `${name}: ${fields(a.input)};`,
    ),
    ...(Object.keys(owned).length ? ["set: { changed: (keyof Owned)[] };"] : []),
    ...(trades ? ["order_ended: { order: EndedOrder };"] : []),
  ];
  const block = (name: string, lines: string[]): string =>
    `  interface ${name} {${lines.map((l) => `\n    ${l}`).join("")}${lines.length ? "\n  " : ""}}`;
  const body = [
    block(
      "Owned",
      Object.entries(owned).map(([name, p]) => `${name}: ${typeOf(p)};`),
    ),
    block("Granted", granted),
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
