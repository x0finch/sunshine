// How OKX does what tools.ts declares: its four tools and how an order goes. `format` is how OKX writes
// things and how its answers read. Nothing here sees a key: `on.sign` signs what is read, the owner signs orders.
import { randomBytes } from "node:crypto";
import { KeyRefused, messageOf, NoAnswer, Refused } from "../common/errors.ts";
import { logger } from "../common/log.ts";
import { Decimal, plain } from "../common/number.ts";
import type {
  Lent,
  LentToOrder,
  Net,
  OrderHandle,
  OrderMessage,
  Service,
} from "../common/service.ts";
import type { OrderRequest, Query, SignedQuery } from "../common/signer.ts";
import { linesOf, sizeOf, titleOf, type OrderSummary } from "../common/summary.ts";
import { urlOf } from "../common/urls.ts";
import { format } from "./format.ts";
import type { okx as spec } from "./tools.ts";

type Secrets = (typeof spec)["secrets"];
type On = LentToOrder<Secrets>;
const log = logger("engine.okx");

export const okx: Service<typeof spec> = {
  title: format.name,
  reach: { origins: Object.values(format.hosts), demoHeaders: format.demoHeaders },
  signs: {
    format,
    async whatItMay(proof, on) {
      const answer = await toOkx(proof, on);
      const info = format.parseKeyInfo(answer);
      if (info.kind === "unknown")
        throw new NoAnswer(`OKX said ${info.reason.slice(0, 80)} of a key`);
      if (info.kind === "refused") throw new KeyRefused(info.reason);
      const { account, main, label, bound } = info;
      const may = (what: string): boolean => info.can.includes(what);
      const [trade, withdraw] = [may("trade"), may("withdraw")];
      const can = { trade, withdraw, more: info.can.some((what) => what !== "read") };
      return { can, account, main, label, idleDays: bound ? null : format.idleDays };
    },
  },
  tools: {
    async readMarket(query, on) {
      if (!isPublic(query.path)) throw new Refused(`readMarket 只读行情，不能读 ${query.path}`);
      const answer = await ask(query, on);
      return format.parseRead(answer);
    },

    async readAccount(query, on) {
      if (!isPrivate(query.path)) throw new Refused(`readAccount 只读账户，不能读 ${query.path}`);
      const answer = await ask(query, on);
      return format.parseRead(answer);
    },

    async proposeOrder({ kind, order, why, minutes }, on) {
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

    // After a restart nobody knows any more what becomes of the order, so it is said again.
    followOrder: ({ orderId }, on) => on.orders.on(orderId, onOrder),
  },
};

/** How an order goes, all of it. Each message runs this once; nothing in here waits for the next. */
async function onOrder(message: OrderMessage, order: OrderHandle, on: On): Promise<void> {
  const { request } = order;
  switch (message.type) {
    // The owner signed. What raises Refused before `send` sends nothing, and it can be signed again.
    case "signed": {
      if (order.kind === "close") await stillCloses(order, on);
      const answer = await order.send(message.signed);
      const result = format.parseSubmitResult(answer);
      if (result.kind === "refused") return order.end({ result: "unfilled", note: result.reason });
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
        const fill = fillOf(format.summarizeOrder(request)!, status);
        return order.end({ result: "filled", fill });
      }
      if (status.kind === "canceled")
        return order.end({ result: "unfilled", note: "这个价格没有人成交" });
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
    const id = `sun${randomBytes(10).toString("hex")}`;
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
async function stillCloses({ id, request }: OrderHandle, on: On): Promise<void> {
  try {
    await closes(request, on);
  } catch (e) {
    log.warn(`order ${id}: ${messageOf(e)}`);
    throw new Refused("现在的持仓和这张平仓单对不上，没有发送");
  }
}

function fillOf(of: OrderSummary, { price, size }: { price: string; size: string }): string {
  const { product, priceCoin, size: wanted } = of;
  const part = new Decimal(size).lt(wanted) ? `（只成交了 ${sizeOf({ product, size })}）` : "";
  return `均价 ${price} ${priceCoin}${part}`;
}

const plainPath = (path: string): boolean =>
  /^\/[\w./-]*$/.test(path) && !path.includes("..") && !path.includes("//");
const isPrivate = (path: string): boolean => plainPath(path) && format.privatePaths.includes(path);
const isPublic = (path: string): boolean =>
  plainPath(path) && format.publicPaths.some((p) => path === p || path.startsWith(`${p}/`));

/** Asks one question: signed with the read-only key when it is about the account, else as anyone. */
async function ask(query: Query, on: On | Lent<Secrets>): Promise<unknown> {
  if (isPrivate(query.path)) {
    const signed = await on.sign("read", query);
    return toOkx(signed, on);
  }
  if (!isPublic(query.path)) throw new Refused(`reading ${query.path} is not allowed`);
  const url = urlOf(format.hosts, query);
  return on.fetch(url);
}

const toOkx = ({ url, ...how }: SignedQuery, on: Net): Promise<unknown> => on.fetch(url, how);
