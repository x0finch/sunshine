// What the platform is able to do for a strategy. One is granted by its name in manifest.json's
// permissions and is there under the same name on `ctx`. How the engine does it is in its own
// capabilities.ts; what is here the back end and the console read too.
import { z } from "zod";
import { VENUES, type VenueId } from "@sunshine/venues/request";
import { address, few, field, MOMENT, text } from "./fields.ts";

export interface Permission {
  says: string;
  /** What it is held to: every parameter of an outside address, and which the code fills in. */
  more: string[];
  /** The strategy's own words for why. */
  why: string;
}
export interface Method {
  /** Where it is under the capability: `get`, or `dvol.get`. */
  path: string[];
  /** What it is called with, one after the other. */
  input: z.ZodType<unknown[]>;
  /** Nothing of it leaves before the owner has signed exactly that. */
  needsApproval: boolean;
  /** What it gives says what the owner has. */
  reveals: boolean;
  /** What the strategy's own code fills in and a stranger reads. */
  fills: string[];
}
export interface Capability<Scope> {
  /** What manifest.json says of it. */
  scope: z.ZodType<Scope>;
  /** That in the owner's words. */
  describe(scope: Scope): Permission[];
  methods(scope: Scope): Method[];
  /** What it is on `ctx`, in the words of sunshine.d.ts. */
  types(scope: Scope): string;
}

const Query = z
  .record(z.string(), z.unknown())
  .nullish()
  .transform((q) => Object.fromEntries(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])));
/** The rest is for whoever proposes to say: the engine tells the strategy why not in its own words. */
const Proposal = z.tuple([
  z.unknown(),
  z.unknown(),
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

/** Every venue is one, the same way. */
function exchange(id: VenueId): Capability<Exchange> {
  const { name } = VENUES[id];
  const says = {
    market: `读 ${name} 行情`,
    account: `能看到你在 ${name} 的账户`,
    trade: "能请你签订单",
  };
  const type = id[0]!.toUpperCase() + id.slice(1);
  return {
    scope: Exchange,
    describe: ({ access, why }) => access.map((a) => ({ says: says[a], more: [], why })),
    methods: ({ access }) => [
      {
        ...{ path: ["get"], needsApproval: false, fills: [] },
        input: z.tuple([z.string(), Query]),
        reveals: access.includes("account"),
      },
      ...(access.includes("trade")
        ? [{ path: ["propose"], input: Proposal, needsApproval: true, reveals: true, fills: [] }]
        : []),
    ],
    types: ({ access }) => `${type}Reads${access.includes("trade") ? ` & ${type}Trades` : ""}`,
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

const web: Capability<Sites> = {
  scope: few(20, z.record(field, Site)),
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
    Object.entries(sites).map(([name, { vary }]) => ({
      ...{ path: [name, "get"], needsApproval: false, reveals: false },
      input: z.tuple([Query]),
      fills: vary,
    })),
  types: (sites) =>
    `{ ${Object.entries(sites)
      .map(([name, s]) => {
        const vary = s.vary.map((v) => JSON.stringify(v)).join(" | ");
        return `${name}: WebSource${vary && `<${vary}>`}`;
      })
      .join("; ")} }`,
};

/** What each may be granted. */
export type Scopes = Record<VenueId, Exchange> & { web: Sites };
export type CapabilityId = keyof Scopes;
export const CAPABILITIES: { [K in CapabilityId]: Capability<Scopes[K]> } = {
  ...(Object.fromEntries(Object.keys(VENUES).map((id) => [id, exchange(id as VenueId)])) as Record<
    VenueId,
    Capability<Exchange>
  >),
  web,
};
const IDS = Object.keys(CAPABILITIES) as CapabilityId[];

export const Permissions = z.strictObject(
  Object.fromEntries(IDS.map((id) => [id, CAPABILITIES[id].scope.optional()])),
) as unknown as z.ZodType<Partial<Scopes>>;
export type Permissions = Partial<Scopes>;

/** Asks each granted capability the same. */
export function granted<T>(
  permissions: Permissions,
  ask: (of: Capability<unknown>, scope: unknown, id: CapabilityId) => T[],
): T[] {
  return IDS.flatMap((id) => {
    const scope = permissions[id];
    return scope === undefined || !Object.keys(scope).length
      ? []
      : ask(CAPABILITIES[id] as Capability<unknown>, scope, id);
  });
}
/** All that `ctx` has of them, each path with the capability's name in front. */
export const methodsOf = (permissions: Permissions): Method[] =>
  granted(permissions, (of, scope, id) =>
    of.methods(scope).map((m) => ({ ...m, path: [id, ...m.path] })),
  );
