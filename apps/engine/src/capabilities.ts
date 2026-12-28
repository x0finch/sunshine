// How the engine does what packages/shared/src/capabilities.ts says that a strategy may be permitted.
// Every capability has the same three: what may be granted, what is said of its keys, and the methods a
// strategy calls. The engine calls them all alike; what one makes of an order, only that one knows. Its
// types come from what is said there: one that is missing, or that leaves a method out or gives it
// other types, does not compile.
import { randomBytes } from "node:crypto";
import { linesOf, sizeOf, titleOf } from "@sunshine/exchanges/request";
import type { ExchangeKey, OrderSummary } from "@sunshine/exchanges/request";
import { Decimal, okx, type Trading } from "@sunshine/exchanges/trading";
import {
  EXCHANGE,
  methodsOf,
  WEB,
  type CapabilityId,
  type InputOf,
  type OutputOf,
  type Permissions,
  type ScopeOf,
  type Spec,
  type Specs,
} from "@sunshine/shared/capabilities";
import type { Built, Exchange, Web } from "./client.ts";
import type { KeyCheck } from "./keys.ts";
import type { OrderTools } from "./orders.ts";
import type { Action, Order } from "./things.ts";
import { logger, messageOf, NoAnswer, Refused } from "./util.ts";

const log = logger("engine.capabilities");

/** What the engine gives every method to work with. */
export interface Tools {
  /** The strategy's own read-only key, opened only when a read needs it. */
  openKey: () => Promise<ExchangeKey>;
  /** The orders of the strategy that calls. */
  order: OrderTools;
  /** Has the strategy that calls hear of something later. */
  tell: (action: Action) => void;
}
export interface Use<Scope> extends Tools {
  scope: Scope;
  /** Where the method is under the capability. */
  path: string[];
}
type Given<T> = T | Promise<T>;
export interface Capability<S extends Spec> {
  scope: S["scope"];
  /** What is to be known of a key of the owner's; null when it works without one. */
  keys: S["keyed"] extends true ? KeyCheck : S["keyed"] extends false ? null : KeyCheck | null;
  methods: {
    [M in keyof S["methods"]]: S["methods"][M] & {
      execute: (input: InputOf<S, M>, use: Use<ScopeOf<S>>) => Given<OutputOf<S, M>>;
    };
  };
}
export type Capabilities = { readonly [K in CapabilityId]: Capability<Specs[K]> };

/** What is known of a key to that capability; null where there is none by that name. */
export const keysTo = (capabilities: Capabilities, id: string): KeyCheck | null =>
  Object.hasOwn(capabilities, id) ? capabilities[id as CapabilityId].keys : null;

function fillOf(of: OrderSummary, { price, size }: { price: string; size: string }): string {
  const { product, priceCoin, size: wanted } = of;
  const part = new Decimal(size).lt(wanted) ? `（只成交了 ${sizeOf({ product, size })}）` : "";
  return `均价 ${price} ${priceCoin}${part}`;
}

async function build(client: Exchange, kind: "open" | "close", order: Order, key: ExchangeKey) {
  let built: Built;
  try {
    built = await client.build({ kind, order }, `sun${randomBytes(10).toString("hex")}`, key);
  } catch (e) {
    if (e instanceof Refused) throw e;
    if (e instanceof NoAnswer) throw new Refused(`交易所没有回应：${messageOf(e)}`);
    log.error("an order", e);
    throw new Refused("交易所的回答看不懂，没有提单");
  }
  // The phone would refuse to sign what it cannot read.
  const summary = client.describe(built.request);
  if (summary === null) throw new Refused("这张单写不成能看懂的请求");
  return { ...built, summary };
}

/** What an order is asked for on its way, and who hears how it ended. All of it comes from what is
 * stored with the order, so after a restart it is said again the same. */
function follow(client: Exchange, id: string, { order, tell }: Tools): void {
  const { kind, content } = order.get(id);
  const request = content.request;
  order.on(id, {
    async check(signed, at, key) {
      const signer = client.signer(request, signed, at);
      if (signer === null) throw new Refused("签名的格式不对，没有发送");
      if (kind === "close")
        await client.closes(request, key).catch((e: unknown) => {
          log.warn(`order ${id}: ${messageOf(e)}`);
          throw new Refused("现在的持仓和这张平仓单对不上，没有发送");
        });
      return signer;
    },
    send: (signed) => client.submit(signed),
    async lookup(key) {
      const status = await client.lookup(request, key);
      return status.kind === "filled"
        ? { kind: "filled", fill: fillOf(client.describe(request)!, status) }
        : status;
    },
    ended: (result) => tell({ type: "order_ended", order: { ...result } }),
  });
}

/** Every exchange is one the same way. */
const exchange = (client: Exchange): Capability<typeof EXCHANGE> => ({
  scope: EXCHANGE.scope,
  keys: client,
  methods: {
    get: {
      ...EXCHANGE.methods.get,
      async execute([path, query], { scope, openKey }) {
        const own = client.isPrivate(path);
        const needs = own ? "account" : "market";
        // The platform's own key for it to look orders up with is not the strategy's to use.
        if (!scope.access.includes(needs))
          throw new Refused(
            `它没有声明要${own ? "看账户" : "读行情"}（permissions.${client.id}.access 里没有 ${needs}），不能读 ${path}`,
          );
        return client.read({ path, query }, own ? await openKey() : null);
      },
    },
    propose: {
      ...EXCHANGE.methods.propose,
      async execute([kind, order, why, minutes], tools) {
        const built = await build(client, kind, order, await tools.openKey());
        const { request, position, estimate, summary } = built;
        const id = await tools.order.create({
          ...{ kind, order, why, minutes },
          content: { capability: client.id, request, position, estimate },
          title: titleOf(summary),
          lines: [...linesOf(summary), ...estimate.map((line) => line.join(" "))],
          signatureSeconds: client.signatureSeconds,
        });
        follow(client, id, tools);
        return id;
      },
    },
    follow: {
      ...EXCHANGE.methods.follow,
      execute: ([id], tools) => follow(client, id, tools),
    },
  },
});

const web = (client: Web): Capability<typeof WEB> => ({
  scope: WEB.scope,
  keys: null,
  methods: {
    get: {
      ...WEB.methods.get,
      execute: ([query], { scope, path: [site = ""] }) => client.read(site, scope[site]!, query),
    },
  },
});

/** Every capability there is; `connect` makes an exchange's client. */
export const capabilitiesFor = (
  connect: (id: string, trading: Trading) => Exchange,
  sites: Web,
): Capabilities => ({ okx: exchange(connect("okx", okx)), web: web(sites) });

/** Runs the method a strategy asks for. Raises Refused unless it was granted. */
export async function use(
  capabilities: Capabilities,
  permissions: Permissions,
  asked: unknown,
  given: unknown,
  tools: Tools,
): Promise<unknown> {
  const said = JSON.stringify(asked);
  const found = methodsOf(permissions).find((m) => JSON.stringify(m.path) === said);
  if (found === undefined) throw new Refused(`它的 manifest 没有写要用 ${said}`);
  const { of, name, path } = found;
  // Which one it is shows only now, so its types are let go of here and nowhere else: what it takes is
  // held to its own schema, and its scope was, as the manifest was read.
  const method = (capabilities[of] as unknown as Capability<Spec>).methods[name]!;
  const read = method.input.safeParse(given);
  if (!read.success)
    throw new Refused(
      `ctx.${path.join(".")}: ${read.error.issues.map((i) => i.message).join("; ")}`,
    );
  const scope = permissions[of];
  return method.output.parse(
    await method.execute(read.data, { ...tools, scope, path: path.slice(1) }),
  );
}
