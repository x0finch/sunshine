// What the platform is able to do for a strategy. One is granted by its name in manifest.json's
// permissions and is there under the same name on `ctx`. How the engine does it is in its own
// capabilities.ts; what is here the back end and the console read too.
import { z } from "zod";
import { SIGNERS } from "@sunshine/exchanges/request";
import { address, few, field, MOMENT, SECONDS_IN, text } from "./fields.ts";

export interface Permission {
  says: string;
  /** What it is held to: every parameter of an outside address, and which the code fills in. */
  more: string[];
  /** The strategy's own words for why. */
  why: string;
}
/** What a capability is held to here and in the engine: the types of both come from it. */
export interface Spec {
  /** Whether it opens with the owner's keys. */
  keyed: boolean;
  /** What manifest.json says of it. */
  scope: z.ZodType;
  /** What each is called with, one after the other, and what it gives back. */
  methods: Record<string, { input: z.ZodType<unknown[]>; output: z.ZodType }>;
}
export type ScopeOf<S extends Spec> = z.output<S["scope"]>;
export type InputOf<S extends Spec, M extends keyof S["methods"]> = z.output<
  S["methods"][M]["input"]
>;
export type OutputOf<S extends Spec, M extends keyof S["methods"]> = z.output<
  S["methods"][M]["output"]
>;
interface Granted<Name> {
  name: Name;
  /** Where it is under the capability: `get`, or `dvol.get`. */
  path: string[];
  /** What the strategy's own code fills in and a stranger reads. */
  fills: string[];
}
export interface Capability<S extends Spec> {
  spec: S;
  /** Whether it reads what the owner has. */
  reads(scope: ScopeOf<S>): boolean;
  /** Whether it asks the owner to sign orders. */
  trades(scope: ScopeOf<S>): boolean;
  /** What it may do, in the owner's words. */
  describe(scope: ScopeOf<S>): Permission[];
  methods(scope: ScopeOf<S>): Granted<keyof S["methods"] & string>[];
  /** What it is on `ctx`, in the words of sunshine.d.ts, and which of its names that takes. */
  types(scope: ScopeOf<S>): string;
  typeNames: string[];
  /** How an agent is told to ask for it. */
  guide: string;
}

const Query = z
  .record(z.string(), z.unknown())
  .nullish()
  .transform((q) => Object.fromEntries(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])));
/** What an order holds is for the exchange to say. */
const Proposal = z.tuple([
  z.enum(["open", "close"], 'kind is "open" or "close"'),
  z.record(z.string(), z.unknown(), "an order is an object"),
  z.unknown().transform(String),
  z.unknown().transform((minutes) => Number(minutes ?? 30)),
]);

const why = text.describe(
  "Why it needs this, in Chinese; the owner reads it beside the permission",
);
const ACCESS = ["market", "account", "trade"] as const;
const Exchange = z.strictObject({
  access: z
    .array(z.enum(ACCESS))
    .min(1)
    .refine((a) => new Set(a).size === a.length, "写重了"),
  why,
});
export type Exchange = z.infer<typeof Exchange>;

export const EXCHANGE = {
  keyed: true,
  scope: Exchange,
  methods: {
    get: { input: z.tuple([z.string(), Query]), output: z.array(z.unknown()) },
    propose: { input: Proposal, output: z.string() },
    follow: { input: z.tuple([z.unknown().transform(String)]), output: z.void() },
  },
} as const satisfies Spec;

/** Every exchange is one, the same way. */
function exchange(id: keyof typeof SIGNERS): Capability<typeof EXCHANGE> {
  const { name, publicPaths, privatePaths } = SIGNERS[id];
  const says = {
    market: `读 ${name} 行情`,
    account: `能看到你在 ${name} 的账户`,
    trade: "能请你签订单",
  };
  const type = id[0]!.toUpperCase() + id.slice(1);
  return {
    spec: EXCHANGE,
    describe: ({ access, why }) => access.map((a) => ({ says: says[a], more: [], why })),
    reads: ({ access }) => access.includes("account"),
    trades: ({ access }) => access.includes("trade"),
    methods: ({ access }) =>
      (access.includes("trade") ? (["get", "propose", "follow"] as const) : (["get"] as const)).map(
        (name) => ({ name, path: [name], fills: [] }),
      ),
    types: ({ access }) => `${type}Reads${access.includes("trade") ? ` & ${type}Trades` : ""}`,
    typeNames: [`${type}Reads`, `${type}Trades`],
    guide: `permissions.${id} {access, why}: access is a list of
  "market"   ${name}'s public data: any path under ${publicPaths.join(" or ")}
  "account"  the owner's account, read only: ${privatePaths.join(", ")}
  "trade"    proposing orders`,
  };
}

/** A query's name as sites have them. */
const word = z.string().regex(/^[\w.[\]-]{1,60}$/);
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
export type Site = z.infer<typeof Site>;
export type Sites = Record<string, Site>;

export const WEB = {
  keyed: false,
  scope: few(20, z.record(field, Site)),
  methods: { get: { input: z.tuple([Query]), output: z.unknown() } },
} as const satisfies Spec;

const web: Capability<typeof WEB> = {
  spec: WEB,
  reads: () => false,
  trades: () => false,
  describe: (sites) =>
    Object.values(sites).map((s) => ({
      says: `读 ${s.url}`,
      more: [
        ...Object.entries(s.query).map(([k, v]) => `${k} 固定为 ${v}`),
        ...(s.vary.length ? [`${s.vary.join("、")} 由它自己填`] : []),
      ],
      why: s.why,
    })),
  methods: (sites) =>
    Object.entries(sites).map(([site, { vary }]) => ({
      ...{ name: "get", path: [site, "get"], fills: vary },
    })),
  types: (sites) =>
    `{ ${Object.entries(sites)
      .map(([name, s]) => {
        const vary = s.vary.map((v) => JSON.stringify(v)).join(" | ");
        return `${name}: WebSource${vary && `<${vary}>`}`;
      })
      .join("; ")} }`,
  typeNames: ["WebSource"],
  guide: `permissions.web {name: {url, query, vary, why}}: one outside address each, https, answering JSON
  url        whole, without a query; no patterns
  query      its parameters, fixed. "{now}" and "{now-30d}" (${Object.keys(SECONDS_IN).join(", ")}) are times the engine fills in, in milliseconds
  vary       names of parameters your code fills in. Never for a strategy that sees the account or trades, nor
             for one that ever did: its state would leave with them. Write one entry for each address then`,
};

/** Everything there is. A new one is added here and nowhere else in this package. */
export const CAPABILITIES = { okx: exchange("okx"), web } satisfies Record<
  keyof typeof SIGNERS,
  Capability<typeof EXCHANGE>
> & { web: Capability<typeof WEB> };
export type CapabilityId = keyof typeof CAPABILITIES;
export type Specs = { [K in CapabilityId]: (typeof CAPABILITIES)[K]["spec"] };
const IDS = Object.keys(CAPABILITIES) as CapabilityId[];

export const Permissions = z.strictObject(
  Object.fromEntries(IDS.map((id) => [id, CAPABILITIES[id].spec.scope.optional()])) as {
    [K in CapabilityId]: z.ZodOptional<Specs[K]["scope"]>;
  },
);
export type Permissions = z.output<typeof Permissions>;

/** Asks each granted capability the same. Which one it is does not matter here, so its own types are let
 * go of: the scope beside it was read by its own schema. */
export function granted<T>(
  permissions: Permissions,
  ask: (of: Capability<Spec>, scope: unknown, id: CapabilityId) => T[],
): T[] {
  return IDS.flatMap((id) => {
    const scope = permissions[id];
    return scope === undefined || !Object.keys(scope).length
      ? []
      : ask(CAPABILITIES[id] as unknown as Capability<Spec>, scope, id);
  });
}
/** All that `ctx` has of them, each path with the capability's name in front. */
export const methodsOf = (permissions: Permissions): (Granted<string> & { of: CapabilityId })[] =>
  granted(permissions, (of, scope, id) =>
    of.methods(scope).map((m) => ({ ...m, of: id, path: [id, ...m.path] })),
  );
