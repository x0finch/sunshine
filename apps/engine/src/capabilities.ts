// How the engine does what packages/shared/src/capabilities.ts says that a strategy may be permitted.
// Every capability has the same three: what may be granted, what is said of its keys, and the methods a
// strategy calls. The engine
// calls them all alike; what one makes of an order, only that one knows.
import { randomBytes } from "node:crypto";
import { linesOf, sizeOf, titleOf } from "@sunshine/exchanges/request";
import type { ExchangeKey, OrderRequest, OrderSummary } from "@sunshine/exchanges/request";
import { Decimal, okx, type Trading } from "@sunshine/exchanges/trading";
import {
  EXCHANGE,
  methodsOf,
  WEB,
  type Capability as Said,
  type Exchange as Access,
  type Method,
  type Permissions,
  type Scopes,
  type Sites,
} from "@sunshine/shared/capabilities";
import type { Built, Exchange, Web } from "./client.ts";
import type { KeyCheck } from "./keys.ts";
import type { OrderTools } from "./orders.ts";
import type { Action, Order } from "./things.ts";
import { logger, messageOf, NoAnswer, Refused } from "./util.ts";

const log = logger("engine.capabilities");
const object = (v: unknown): v is Order => typeof v === "object" && v !== null && !Array.isArray(v);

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
export interface Capability {
  scope: Said<any>["scope"];
  /** Null when it works without a key. */
  keys: KeyCheck | null;
  methods: Record<
    string,
    { input: Method["input"]; execute(input: any[], use: Use<any>): unknown }
  >;
}
export type Capabilities = ReadonlyMap<string, Capability>;

function fillOf(of: OrderSummary, { price, size }: { price: string; size: string }): string {
  const { product, priceCoin, size: wanted } = of;
  const part = new Decimal(size).lt(wanted) ? `（只成交了 ${sizeOf({ product, size })}）` : "";
  return `均价 ${price} ${priceCoin}${part}`;
}

async function build(client: Exchange, kind: unknown, order: unknown, key: ExchangeKey) {
  if (kind !== "open" && kind !== "close") throw new Refused('kind is "open" or "close"');
  if (!object(order)) throw new Refused("an order is an object");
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
  return { ...built, kind: kind as "open" | "close", order, summary };
}

/** What an order is asked for on its way, and who hears how it ended. All of it comes from what is
 * stored with the order, so after a restart it is said again the same. */
function follow(client: Exchange, id: string, { order, tell }: Tools): void {
  const { kind, content } = order.get(id);
  const request = content.request as OrderRequest;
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
const exchange = (client: Exchange): Capability => ({
  scope: EXCHANGE.scope,
  keys: client,
  methods: {
    get: {
      ...EXCHANGE.methods.get,
      async execute([path, query], { scope, openKey }: Use<Access>) {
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
      async execute([kind, wanted, why, minutes], tools: Use<Access>) {
        const built = await build(client, kind, wanted, await tools.openKey());
        const { request, position, estimate, summary } = built;
        const id = await tools.order.create({
          ...{ kind: built.kind, order: built.order, why, minutes },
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
      execute: ([id], tools: Use<Access>) => follow(client, id, tools),
    },
  },
});

const web = (client: Web): Capability => ({
  scope: WEB.scope,
  keys: null,
  methods: {
    get: {
      ...WEB.methods.get,
      execute: ([query], { scope, path }: Use<Sites>) =>
        client.read(path[0]!, scope[path[0]!]!, query),
    },
  },
});

/** Every capability there is; `connect` makes an exchange's client. */
export const capabilitiesFor = (
  connect: (id: string, trading: Trading) => Exchange,
  sites: Web,
): Capabilities =>
  new Map([
    ["okx", exchange(connect("okx", okx))],
    ["web", web(sites)],
  ]);

/** Runs the method a strategy asks for. Raises Refused unless it was granted. */
export async function use(
  capabilities: Capabilities,
  permissions: Permissions,
  asked: unknown,
  given: unknown,
  tools: Tools,
): Promise<unknown> {
  const said = JSON.stringify(asked);
  const method = methodsOf(permissions).find((m) => JSON.stringify(m.path) === said);
  if (method === undefined) throw new Refused(`它的 manifest 没有写要用 ${said}`);
  const read = method.input.safeParse(given);
  if (!read.success)
    throw new Refused(
      `ctx.${method.path.join(".")}: ${read.error.issues.map((i) => i.message).join("; ")}`,
    );
  const [id, ...path] = method.path;
  const scope = permissions[id as keyof Scopes];
  return capabilities
    .get(id!)!
    .methods[path.at(-1)!]!.execute(read.data, { ...tools, scope, path });
}
