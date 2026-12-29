// OKX as a capability: its tools, each written once, and how an order of it goes. `format` is how OKX
// writes things and how its answers read. Nothing here sees a key: `on.sign` signs what is read, the
// owner signs orders. The pages and the back end read what the tools are and call none.
import { z } from "zod";
import { KeyRefused, messageOf, NoAnswer, Refused } from "../common/errors.ts";
import { logger } from "../common/log.ts";
import { plain } from "../common/number.ts";
import type { OrderRequest, Query, SignedQuery } from "../common/signer.ts";
import { linesOf, titleOf } from "../common/summary.ts";
import {
  capability,
  Orders,
  Read,
  type EngineForOrder,
  type Message,
  type Net,
  type Order,
} from "../common/capability.ts";
import { urlOf } from "../common/urls.ts";
import { format, OkxOrder } from "./format.ts";
import { HOSTS, okx as signer, ORDER_PATH } from "./sign.ts";

const { secrets } = signer;
/** What a strategy may read: whatever begins so of what anyone may, and one by one what is about the
 * owner's account. */
const publicPaths = ["/api/v5/public", "/api/v5/market"];
const account = (...names: string[]): string[] => names.map((name) => `/api/v5/account/${name}`);
const trade = (...names: string[]): string[] => names.map((name) => `/api/v5/trade/${name}`);
// What the account holds and did. Left out are deposit addresses, sub-accounts, borrowing and what
// only prepares a change.
const privatePaths = [
  ...account("balance", "positions", "positions-history", "account-position-risk", "risk-state"),
  ...account("config", "instruments", "leverage-info", "greeks", "trade-fee"),
  ...account("max-size", "max-avail-size", "bills", "bills-archive"),
  ORDER_PATH,
  ...trade("orders-pending", "orders-history", "orders-history-archive", "fills", "fills-history"),
];
type Secrets = typeof secrets;
type On = EngineForOrder<Secrets>;
const log = logger("engine.okx");

const Rows = z.array(z.unknown());

export const okx = capability({
  title: format.name,
  origins: Object.values(HOSTS),
  secrets,
  async readKeyInfo(proof, on) {
    const answer = await toOkx(proof, on);
    const info = format.parseKeyInfo(answer);
    if (info.kind === "unknown")
      throw new NoAnswer(`OKX said ${info.reason.slice(0, 80)} of a key`);
    if (info.kind === "refused") throw new KeyRefused(info.reason);
    const { account, label, bound } = info;
    const may = (what: string): boolean => info.can.includes(what);
    const [trade, withdraw] = [may("trade"), may("withdraw")];
    const can = { trade, withdraw, more: info.can.some((what) => what !== "read") };
    return { can, account, label, idleDays: bound ? null : format.idleDays };
  },
  tools: {
    readMarket: {
      title: "读 OKX 行情",
      description: `OKX's public data: ctx.okx.readMarket({path, query}) gives the data of its answer, for any path under ${publicPaths.join(" or ")}`,
      ...{ inputSchema: Read, outputSchema: Rows },
      annotations: { readOnlyHint: true },
      secrets: [],
      async call(query, on) {
        if (!isPublic(query.path)) throw new Refused(`readMarket 只读行情，不能读 ${query.path}`);
        const answer = await ask(query, on);
        return format.parseRead(answer);
      },
    },

    readAccount: {
      title: "能看到你在 OKX 的账户",
      description: `the owner's account, read only, as readMarket reads: ${privatePaths.join(", ")}`,
      ...{ inputSchema: Read, outputSchema: Rows },
      annotations: { readOnlyHint: true },
      secrets: ["read"],
      async call(query, on) {
        if (!isPrivate(query.path)) throw new Refused(`readAccount 只读账户，不能读 ${query.path}`);
        const answer = await ask(query, on);
        return format.parseRead(answer);
      },
    },

    proposeOrder: {
      title: "能请你签订单",
      description: `proposing orders: ctx.okx.proposeOrder({kind, order, why, minutes}) asks the owner for one, of
      one option, perpetual swap, future or spot pair. Name okx.followOrder too: after a restart nothing
      else follows them
        {"instrument": "BTC-USD-270108-100000-C", "side": "buy", "size": "1", "price": "0.0048"}
      instrument is OKX's name of it (BTC-USDT-SWAP, BTC-USD-270326, BTC-USDT); size counts contracts, or
      for spot the coin; price is of one coin, in what OKX quotes it in. Nothing is rounded: what does not
      fit OKX's lot and tick is refused, with why. It fills at once at that price or better, or what is
      left of it is canceled. A close may not exceed the position OKX holds, or for spot the coin's
      available balance; spot opens by buying and closes by selling. Leverage is what the owner set at
      OKX. margin: "isolated" is for contracts whose margin is kept apart (else "cross"; close as you
      opened), and fill: "all" fills whole or not at all`,
      ...Orders.propose(OkxOrder),
      annotations: { readOnlyHint: false },
      // The platform looks orders and positions up with the read-only one.
      secrets: ["trade", "read"],
      async call({ kind, order, why, minutes }, on) {
        const { request, estimate, position } = await write(kind, order, on);
        // The phone would refuse to sign what it cannot read.
        const summary = format.summarizeOrder(request);
        if (summary === null) throw new Refused("这张单写不成能看懂的请求");
        const orderId = await on.orders.create({
          secret: "trade",
          ...{ kind, order, why, minutes },
          content: { request, position, estimate },
          title: titleOf(summary),
          lines: [...linesOf(summary), ...estimate.map((line) => line.join(" "))],
          signatureSeconds: format.signatureSeconds,
        });
        on.orders.on(orderId, onOrder);
        return { orderId };
      },
    },

    followOrder: {
      title: "接着跟自己提过的单",
      description:
        "ctx.okx.followOrder({orderId}) at the action start, for an order you still wait for: after a restart nobody knows any more what becomes of it",
      ...Orders.follow,
      annotations: { readOnlyHint: true },
      secrets: ["trade", "read"],
      call: ({ orderId }, on) => on.orders.on(orderId, onOrder),
    },
  },
});

/** How an order goes, all of it. Each message runs this once; nothing in here waits for the next. */
async function onOrder(message: Message, order: Order, on: On): Promise<void> {
  const { request } = order;
  switch (message.type) {
    // The owner signed. What raises Refused before `send` sends nothing, and it can be signed again.
    case "signed": {
      if (order.kind === "close") await stillCloses(order, on);
      const answer = await order.send(message.signed);
      const result = format.parseSubmitResult(answer);
      if (result.kind === "refused")
        return order.end({ result: "rejected", reason: result.reason });
      if (result.kind === "expired") return order.again(result.reason);
      // It may have arrived, so it is looked up and never sent again.
      if (result.kind === "unknown")
        throw new NoAnswer("OKX did not say whether it took the order");
      return;
    }

    // Time to ask what became of it. While there is nothing to say of it, another look follows.
    case "look": {
      const query = format.buildOrderStatusQuery(request);
      const answer = await ask(query, on);
      const status = format.parseOrderStatus(answer);
      if (status.kind === "filled") {
        const { size, price } = status;
        return order.end({ result: "filled", size, price });
      }
      if (status.kind === "canceled") return order.end({ result: "unfilled" });
      if (status.kind === "notFound") return order.again();
      return;
    }

    default:
      message satisfies never;
  }
}

/** Writes an order as OKX takes it. Raises Refused when that cannot be done exactly as it is meant. */
async function write(kind: "open" | "close", order: Record<string, unknown>, on: On) {
  try {
    const intent = { kind, order };
    const data: Record<string, unknown> = {};
    for (const [name, query] of Object.entries(format.buildPreTradeQueries(intent)))
      data[name] = await ask(query, on);
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    const id = `sun${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    const request = format.buildOrderRequest(intent, id, data);
    const estimate = format.estimateOrder(request, data);
    let position = "开仓";
    if (kind === "close") position = await closes(request, on);
    return { request, estimate, position };
  } catch (e) {
    if (e instanceof Refused) throw e;
    if (e instanceof NoAnswer) throw new Refused(`交易所没有回应：${messageOf(e)}`);
    log.error("an order", e);
    throw new Refused("交易所的回答看不懂，没有提单");
  }
}

/** What the position becomes. Raises when the order would do more than close it. */
async function closes(request: OrderRequest, on: On): Promise<string> {
  const query = format.buildPositionQuery(request);
  const answer = await ask(query, on);
  const held = format.parsePosition(request, answer);
  if (held === null) throw new Refused("读不到现在的持仓");
  const change = format.calculatePositionChange(request);
  const wrongWay = held.isZero() || change.isZero() || held.gt(0) === change.gt(0);
  if (wrongWay || change.abs().gt(held.abs()))
    throw new Refused(`平仓数量超过了现在的持仓（${plain(held)}）`);
  return `${plain(held)} → ${plain(held.plus(change))}`;
}
async function stillCloses({ id, request }: Order, on: On): Promise<void> {
  try {
    await closes(request, on);
  } catch (e) {
    log.warn(`order ${id}: ${messageOf(e)}`);
    throw new Refused("现在的持仓和这张平仓单对不上，没有发送");
  }
}

const plainPath = (path: string): boolean =>
  /^\/[\w./-]*$/.test(path) && !path.includes("..") && !path.includes("//");
const isPrivate = (path: string): boolean => plainPath(path) && privatePaths.includes(path);
const isPublic = (path: string): boolean =>
  plainPath(path) && publicPaths.some((p) => path === p || path.startsWith(`${p}/`));

/** Asks one question: signed with the read-only key when it is about the account, else as anyone. */
async function ask(query: Query, on: On): Promise<unknown> {
  if (isPrivate(query.path)) {
    const signed = await on.sign("read", query);
    return toOkx(signed, on);
  }
  if (!isPublic(query.path)) throw new Refused(`reading ${query.path} is not allowed`);
  const url = urlOf(HOSTS, query);
  return on.fetch(url);
}

const toOkx = ({ url, ...how }: SignedQuery, on: Net): Promise<unknown> => on.fetch(url, how);
