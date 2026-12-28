// Another exchange, with three keys under names of its own: one line in each list of services, as a
// real one would be added, and nothing else of the platform is told of it. It is loaded before
// anything reads those lists (another.test.ts), in a process of its own.
import { createHmac, randomUUID } from "node:crypto";
import { signerOf, SIGNERS, urlOf, type Signer } from "@sunshine/exchanges/request";
import { SERVICES as DECLARED } from "@sunshine/shared/services/all";
import { Orders, type ServiceSpec } from "@sunshine/shared/services/spec";
import type {
  LentToOrder,
  OrderHandle,
  OrderMessage,
  Service,
} from "../../src/services/service.ts";

export const HOST = "https://another.example";
const HOSTS = { "/": HOST };
const FIELDS = [
  { name: "key", label: "Key", wrong: "" },
  { name: "secret", label: "Secret", wrong: "" },
];
const signature = (secret: string, at: string, url: string, body = ""): string =>
  createHmac("sha256", secret)
    .update(at + url + body)
    .digest("hex");

const format = {
  name: "另一家",
  secrets: {
    read: { title: "另一家 只读密钥", signing: "auto", fields: FIELDS },
    spot: { title: "另一家 现货交易密钥", signing: "manual", fields: FIELDS },
    swap: { title: "另一家 合约交易密钥", signing: "manual", fields: FIELDS },
  },
  hosts: HOSTS,
  publicPaths: [],
  privatePaths: ["/me", "/order"],
  demoHeaders: {},
  signatureSeconds: 30,
  buildKeyInfoQuery: () => ({ path: "/me", query: {} }),
  summarizeOrder: ({ body }) => {
    const { size, price } = JSON.parse(body) as { size: string; price: string };
    const product = { kind: "spot", coin: "BTC" } as const;
    return { side: "buy", product, size, price, priceCoin: "USDT", terms: [] };
  },
  async signOrder({ method, url, body }, key, at) {
    const sign = signature(key.secret!, at, url, body);
    return { method, url, body, headers: { "x-key": key.key!, "x-at": at, "x-sign": sign } };
  },
  async signQuery(query, key, at) {
    const url = urlOf(HOSTS, query);
    const sign = signature(key.secret!, at, url);
    return { method: "GET", url, headers: { "x-key": key.key!, "x-at": at, "x-sign": sign } };
  },
  readSigner(what, signed, at) {
    const { headers, ...rest } = signed as { headers: Record<string, string> };
    const wanted = "body" in what ? what : { method: "GET", url: urlOf(HOSTS, what) };
    const same = Object.entries(wanted).every(
      ([k, v]) => (rest as typeof wanted)[k as "url"] === v,
    );
    return same && headers["x-at"] === at ? headers["x-key"]! : null;
  },
} as const satisfies Signer;

const both = { outside: false, guide: "an order" } as const;
const propose = { ...both, ...Orders.propose };
const follow = { ...both, ...Orders.follow, title: "接着跟自己提过的单" };
const spec = {
  secrets: format.secrets,
  tools: {
    proposeSpot: {
      ...{ ...propose, title: "能请你签现货订单", secrets: ["spot", "read"] },
      brings: ["followSpot"],
    },
    followSpot: { ...follow, secrets: ["spot", "read"] },
    proposeSwap: {
      ...{ ...propose, title: "能请你签合约订单", secrets: ["swap", "read"] },
      brings: ["followSwap"],
    },
    followSwap: { ...follow, secrets: ["swap", "read"] },
  },
} as const satisfies ServiceSpec;
type Secrets = (typeof spec)["secrets"];

/** What is asked for, and the key it is asked to be signed with. */
const wanted = (size: string, on: string) => ({
  ...{ kind: "open" as const, order: { size }, why: "试", minutes: 10, signatureSeconds: 30 },
  ...{ title: `买入 ${size} 个`, lines: [] },
  content: {
    ...{ position: "开仓", estimate: [] },
    request: {
      method: "POST" as const,
      url: `${HOST}/order`,
      body: JSON.stringify({ on, id: randomUUID(), size, price: "100000" }),
    },
  },
});

async function onOrder(
  message: OrderMessage,
  order: OrderHandle,
  on: LentToOrder<Secrets>,
): Promise<void> {
  if (message.type === "signed") {
    const answer = (await order.send(message.signed)) as { refused?: string };
    if (answer.refused) order.end({ result: "unfilled", note: answer.refused });
    return;
  }
  const { id } = JSON.parse(order.request.body) as { id: string };
  const signed = await on.sign("read", { path: "/order", query: { id } });
  const { url, ...how } = signed;
  const { filled } = (await on.fetch(url, how)) as { filled: boolean };
  if (filled) order.end({ result: "filled", fill: "全部成交" });
  else order.again();
}

const service: Service<typeof spec> = {
  title: "另一家",
  reach: { origins: [HOST], demoHeaders: {} },
  signs: {
    format,
    async whatItMay({ url, ...how }, on) {
      const answer = await on.fetch(url, how);
      const { can, account } = answer as { can: string[]; account: string };
      const [trade, withdraw] = [can.includes("trade"), can.includes("withdraw")];
      return {
        can: { trade, withdraw, more: trade },
        account,
        main: true,
        label: "",
        idleDays: null,
      };
    },
  },
  tools: {
    async proposeSpot({ order }, on) {
      const { size, secret = "spot" } = order as { size: string; secret?: string };
      // What the compiler would not let a service write: a strategy may ask it for another key.
      const orderId = await on.orders.create({ ...wanted(size, "spot"), secret: secret as "spot" });
      on.orders.on(orderId, onOrder);
      return { orderId };
    },
    followSpot: ({ orderId }, on) => on.orders.on(orderId, onOrder),
    async proposeSwap({ order }, on) {
      const { size } = order as { size: string };
      const orderId = await on.orders.create({ ...wanted(size, "swap"), secret: "swap" });
      on.orders.on(orderId, onOrder);
      return { orderId };
    },
    followSwap: ({ orderId }, on) => on.orders.on(orderId, onOrder),
  },
};

Object.assign(SIGNERS, { another: format });
Object.assign(DECLARED, { another: spec });
// Only now: it reads the two lists above as it loads.
const { SERVICES } = await import("../../src/services.ts");
Object.assign(SERVICES, { another: service });
if (signerOf("another") === null) throw new Error("the other exchange is not there");
