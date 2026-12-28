// The services a strategy may be connected to, each with its tools. A line of manifest.json's
// permissions approves one tool, which is then there under the service's name on `ctx`. How the engine
// does it is in its own services/; what is here the back end and the console read too.
import { z } from "zod";
import { SIGNERS } from "@sunshine/exchanges/request";
import type { SecretSpec } from "@sunshine/exchanges/request";
import { address, field, MOMENT, SECONDS_IN, text } from "./fields.ts";

/** What a tool is, for whoever approves, calls or runs it: the types of all three come from it. */
export interface ToolSpec<Secret extends string = string> {
  /** What approving it lets the strategy do, in the owner's words. */
  title: string;
  /** Which of the service's secrets it takes, the platform's own use of them included. */
  secrets: readonly Secret[];
  /** Whether a stranger reads what it is called with. The manifest then says what that is. */
  outside: boolean;
  /** Tools of the same service that are approved with it and have no line of their own. */
  brings?: readonly string[];
  input: z.ZodType;
  output: z.ZodType;
}
/** What it is run with, and what it may give back. */
export type InputOf<T extends ToolSpec> = z.output<T["input"]>;
export type OutputOf<T extends ToolSpec> = z.input<T["output"]>;
export interface ServiceSpec {
  secrets: Record<string, SecretSpec>;
  tools: Record<string, ToolSpec>;
}

const Words = z
  .record(z.string(), z.unknown())
  .nullish()
  .transform((q) => Object.fromEntries(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])));
const Read = z.strictObject({ path: z.string(), query: Words });
const Orders = {
  propose: {
    input: z.strictObject({
      kind: z.enum(["open", "close"], 'kind is "open" or "close"'),
      /** What an order holds is for the exchange to say. */
      order: z.record(z.string(), z.unknown(), "an order is an object"),
      why: z.string("why is a text"),
      minutes: z.number("minutes is a number").default(30),
    }),
    output: z.object({ orderId: z.string() }),
  },
  follow: {
    input: z.strictObject({ orderId: z.unknown().transform(String) }),
    output: z.void(),
  },
};

/** Every exchange is one, the same way. */
const exchange = <K extends keyof typeof SIGNERS>(id: K) => {
  const { name, secrets } = SIGNERS[id];
  return {
    secrets,
    tools: {
      readMarket: {
        ...{ title: `读 ${name} 行情`, secrets: [], outside: false },
        ...{ input: Read, output: z.array(z.unknown()) },
      },
      readAccount: {
        ...{ title: `能看到你在 ${name} 的账户`, secrets: ["read"], outside: false },
        ...{ input: Read, output: z.array(z.unknown()) },
      },
      proposeOrder: {
        // The platform looks orders and positions up with the read-only one.
        ...{ title: "能请你签订单", secrets: ["trade", "read"], outside: false },
        brings: ["followOrder"],
        ...Orders.propose,
      },
      followOrder: {
        ...{ title: "接着跟自己提过的单", secrets: ["trade", "read"], outside: false },
        ...Orders.follow,
      },
    },
  } as const satisfies ServiceSpec;
};
export type ExchangeSpec = ReturnType<typeof exchange>;

/** A parameter's name as sites have them. */
const word = z.string().regex(/^[\w.[\]-]{1,60}$/);
const fixed = z.union([
  z.number(),
  z
    .string()
    .max(200)
    .refine((v) => !/[{}]/.test(v) || MOMENT.test(v), "只能写 {now} 或 {now-30d} 这样的时间"),
]);
const Fetch = z.object({ url: address }).catchall(z.union([z.string(), z.number()]));

/** Any other site there is: the platform knows none of them. */
const web = {
  secrets: {},
  tools: {
    fetch: { title: "读", secrets: [], outside: true, input: Fetch, output: z.unknown() },
  },
} as const satisfies ServiceSpec;
export type WebSpec = typeof web;

/** Everything there is. A new one is added here and nowhere else in this package. */
export const SERVICES = { okx: exchange("okx"), web } satisfies Record<
  keyof typeof SIGNERS,
  ExchangeSpec
> & { web: WebSpec };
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

const why = text.describe(
  "Why it needs this, in Chinese; the owner reads it beside the permission",
);
/** One line of permissions. What goes outside has its parameters written down, under a name. */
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
export const Permissions = z.array(Line).max(30, "最多 30 行");
export type Permissions = z.output<typeof Permissions>;

export interface Granted {
  service: ServiceId;
  tool: string;
  spec: ToolSpec;
  /** Where it is on `ctx`. */
  path: [service: ServiceId, name: string];
  line: Line;
}
/** What `ctx` has of them. */
export const granted = (permissions: Permissions): Granted[] =>
  permissions.flatMap((line) => {
    const [service, name] = split(line.tool);
    const all = toolsOf(service);
    return [name, ...(all[name]!.brings ?? [])].map((tool): Granted => {
      const as = "as" in line ? line.as : tool;
      return { service, tool, spec: all[tool]!, path: [service, as], line };
    });
  });

/** What is wrong with them that no line says by itself. */
export function permissionProblems(permissions: Permissions): string[] {
  const out: string[] = [];
  const all = granted(permissions);
  const seen = new Set<string>();
  for (const { path } of all) {
    const name = path.join(".");
    if (seen.has(name)) out.push(`permissions: ctx.${name} is there twice`);
    seen.add(name);
  }
  if (new Set(all.filter((g) => g.spec.secrets.length).map((g) => g.service)).size > 1)
    out.push("permissions: a strategy has one exchange at most");
  const personal = all.some((g) => g.spec.secrets.length);
  for (const line of permissions) {
    if (!("fixed" in line)) continue;
    const at = `permissions ${line.as}`;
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

const exchanges = Object.entries(SIGNERS)
  .map(
    ([id, { name, publicPaths, privatePaths }]) =>
      `  "${id}.readMarket"    ${name}'s public data: any path under ${publicPaths.join(" or ")}
  "${id}.readAccount"   the owner's account, read only: ${privatePaths.join(", ")}
  "${id}.proposeOrder"  proposing orders; ctx.${id}.followOrder comes with it
`,
  )
  .join("");
/** How an agent is told to ask for them. */
export const PERMISSIONS_GUIDE = `permissions [{tool, why}]: one line for each tool, which is then there on ctx
${exchanges}  "web.fetch"         one outside address, https, answering JSON. Its line has also
      as      the name it gets: "as": "dvol" is ctx.web.dvol()
      fixed   {"url": the whole address without a query, and each of its parameters}. "{now}" and "{now-30d}"
              (${Object.keys(SECONDS_IN).join(", ")}) are times the engine fills in, in milliseconds
      free    names of parameters your code fills in: ctx.web.dvol({name: value}). Never for a strategy that
              sees the account or trades, nor for one that ever did: its state would leave with them. Write
              one line for each address then`;
