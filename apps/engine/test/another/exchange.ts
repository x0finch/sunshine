// Another exchange, with three keys under names of its own: one line in each of the two lists, as a
// real one would be added, and nothing else of the platform is told of it. It is loaded before
// anything reads those lists (another.test.ts), in a process of its own.
import { createHmac, randomUUID } from "node:crypto";
import { signerOf, SIGNERS, urlOf, type Signer } from "@sunshine/capabilities/sign";
import {
  capability,
  Orders,
  CAPABILITIES,
  type EngineForOrder,
  type Message,
  type Order,
  type Tool,
} from "@sunshine/capabilities/tools";
import { z } from "zod";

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

const { secrets } = format;
type Secrets = typeof secrets;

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

async function onOrder(message: Message, order: Order, on: EngineForOrder<Secrets>): Promise<void> {
  if (message.type === "signed") {
    const answer = (await order.send(message.signed)) as { refused?: string };
    if (answer.refused) order.end({ result: "rejected", reason: answer.refused });
    return;
  }
  const { id, size, price } = JSON.parse(order.request.body) as Record<string, string>;
  const signed = await on.sign("read", { path: "/order", query: { id: id! } });
  const { url, ...how } = signed;
  const { filled } = (await on.fetch(url, how)) as { filled: boolean };
  if (filled) order.end({ result: "filled", size: size!, price: price! });
  else order.again();
}

/** An order of it: how much, and for a test the key it is to be signed with. */
const AnotherOrder = z.strictObject({
  size: z.string(),
  secret: z.enum(["spot", "swap"]).optional(),
});
const propose = Orders.propose(AnotherOrder);
type Proposes = Tool<Secrets, typeof propose.inputSchema, typeof propose.outputSchema>;
const proposes = (title: string, secret: "spot" | "swap"): Proposes => ({
  ...{ title, description: "an order" },
  ...propose,
  annotations: { readOnlyHint: false },
  secrets: [secret, "read"],
  async call({ order }, on) {
    const { size, secret: asked = secret } = order;
    // What the compiler would not let a capability write: a strategy may ask it for another key.
    const orderId = await on.orders.create({ ...wanted(size, secret), secret: asked });
    on.orders.on(orderId, onOrder);
    return { orderId };
  },
});
const { follow } = Orders;
type Follows = Tool<Secrets, typeof follow.inputSchema, typeof follow.outputSchema>;
const follows = (secret: "spot" | "swap"): Follows => ({
  ...{ title: "接着跟自己提过的单", description: "following it" },
  ...follow,
  annotations: { readOnlyHint: true },
  secrets: [secret, "read"],
  call: ({ orderId }, on) => on.orders.on(orderId, onOrder),
});

const another = capability({
  title: "另一家",
  origins: [HOST],
  secrets,
  async readKeyInfo({ url, ...how }, on) {
    const answer = await on.fetch(url, how);
    const { can, account } = answer as { can: string[]; account: string };
    const [trade, withdraw] = [can.includes("trade"), can.includes("withdraw")];
    return {
      can: { trade, withdraw, more: trade },
      account,
      label: "",
      idleDays: null,
    };
  },
  tools: {
    proposeSpot: proposes("能请你签现货订单", "spot"),
    followSpot: follows("spot"),
    proposeSwap: proposes("能请你签合约订单", "swap"),
    followSwap: follows("swap"),
  },
});

Object.assign(SIGNERS, { another: format });
Object.assign(CAPABILITIES, { another });
if (signerOf("another") === null) throw new Error("the other exchange is not there");
