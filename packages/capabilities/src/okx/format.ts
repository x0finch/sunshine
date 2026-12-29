// How OKX writes an order and how its answers read, for the engine alone. Nothing here sends anything,
// remembers anything or decides what happens next. It trades options, perpetual swaps, futures and spot, each order filled at once or canceled.
//
// An order is {instrument, side, size, price}: contracts, or for spot the coin; the price is of one
// coin. It may say margin ("cross" unless "isolated") and fill ("partial" unless "all"). Nothing is
// rounded: what does not fit is refused.
import { z } from "zod";
import { Decimal, plain } from "../common/number.ts";
import { Refused } from "../common/errors.ts";
import type { OrderRequest, Query, Signer } from "../common/signer.ts";
import { KEY_WRONG, okx as signer, ORDER_PATH, ORDER_URL, readInstrument } from "./sign.ts";

/** What a strategy wants. What an order holds is the exchange's own to say. */
interface Intent {
  kind: "open" | "close";
  /** As the strategy wrote it. */
  order: Record<string, unknown>;
}
/** The answers to the queries before an order, by the same names. */
type PreTradeData = Record<string, unknown>;
type SubmitResult =
  | { kind: "accepted" }
  | { kind: "refused"; reason: string }
  | { kind: "expired"; reason: string }
  | { kind: "unknown"; reason: string };
type OrderStatus =
  | { kind: "filled"; price: string; size: string }
  | { kind: "canceled" }
  | { kind: "live" }
  | { kind: "notFound" }
  | { kind: "unknown" };
type KeyInfo =
  | {
      kind: "known";
      account: string;
      can: string[];
      bound: boolean;
      label: string;
    }
  | { kind: "refused"; reason: string }
  | { kind: "unknown"; reason: string };

/** What this file has beside the signer. build… writes what is to be sent, parse… reads what
 * came back. */
interface Trader {
  /** Days without use after which it stops a trade key that is bound to no IP. */
  idleDays: number;

  buildPreTradeQueries(intent: Intent): Record<string, Query>;
  /** Throws Refused when the exchange would not take it exactly as it is meant; nothing is rounded. */
  buildOrderRequest(intent: Intent, orderId: string, data: PreTradeData): OrderRequest;
  /** What the order comes to by the size of a contract, which the request does not say. */
  estimateOrder(request: OrderRequest, data: PreTradeData): [label: string, words: string][];

  parseSubmitResult(answer: unknown): SubmitResult;
  buildOrderStatusQuery(request: OrderRequest): Query;
  parseOrderStatus(answer: unknown): OrderStatus;

  /** The signed size it adds to what is held. */
  calculatePositionChange(request: OrderRequest): Decimal;
  buildPositionQuery(request: OrderRequest): Query;
  /** What is held of what this order trades; null when the answer does not say. */
  parsePosition(request: OrderRequest, answer: unknown): Decimal | null;

  parseKeyInfo(answer: unknown): KeyInfo;
  /** What an answer holds. Throws Refused when it says that something went wrong, so that nobody takes
   * a failure for an empty account. */
  parseRead(answer: unknown): unknown[];
}

type Row = Record<string, any>;
interface Answer {
  code?: string;
  msg?: string;
  data?: Row[];
}
/** The order as it stands in the request that is signed. */
interface Body {
  instId: string;
  tdMode: "cash" | "cross" | "isolated";
  clOrdId: string;
  side: "buy" | "sell";
  ordType: "ioc" | "fok";
  px: string;
  sz: string;
  posSide?: "long" | "short";
  reduceOnly?: true;
}

const TYPES = { option: "OPTION", future: "FUTURES", swap: "SWAP", spot: "SPOT" };
// acctLv: how the account is run.
const SPOT_MODE = "1";
const FUTURES_MODE = "2";
const MULTI_CURRENCY = "3";
// "The capability did not finish": the order may or may not exist.
const NOT_FINISHED = ["50001", "50004", "50005", "50013", "50026"];
const EXPIRED = "50102";
const NO_SUCH_ORDER = "51603";
// What OKX answers for a key that can never be used here.
const DEAD: Record<string, string> = {
  "50007": "OKX 冻结了这个账户",
  "50008": "OKX 说这个账户不存在",
  "50100": "OKX 冻结了这把密钥",
  "50101": "这把密钥不是实盘的",
  "50105": KEY_WRONG.passphrase,
  "50110": "密钥绑定了别的 IP，请在 OKX 解除绑定",
  "50111": KEY_WRONG.key,
  "50113": KEY_WRONG.secret,
  "50119": KEY_WRONG.key,
  "50120": "这把密钥没有读取权限，请在 OKX 打开",
};
// What a person has to know of the refusals met most; the rest are shown in OKX's own words.
const REFUSED: Record<string, string> = {
  "50011": "请求太频繁",
  "51008": "余额不足",
  "51010": "账户模式不支持这种订单",
  "51020": "数量低于最小下单量",
};

function first(answer: unknown): [code: string, row: Row] {
  const { code, data } = (answer ?? {}) as Answer;
  return [String(code ?? ""), (Array.isArray(data) && data[0]) || {}];
}
const bodyOf = (request: OrderRequest): Body => JSON.parse(request.body) as Body;

function number(order: Row, name: string): Decimal {
  let value: Decimal;
  try {
    value = new Decimal(order[name]);
  } catch {
    throw new Refused(`${name} 不是数字`);
  }
  if (!value.isFinite() || value.lte(0)) throw new Refused(`${name} 要大于 0`);
  return value;
}

const NEEDS = "订单要有 instrument、side、size、price，另外只能写 margin 和 fill";
const NO_PRODUCT =
  "看不懂这个产品。支持期权、永续、交割和现货，比如 BTC-USD-270108-100000-C、BTC-USDT-SWAP、BTC-USD-270326、BTC-USDT";
/** Says that a field is missing before it says what is wrong with it. */
const or = (wrong: string) => ({
  error: ({ input }: { input?: unknown }) => (input === undefined ? NEEDS : wrong),
});
const Amount = (name: string) => z.union([z.string(), z.number()], or(`${name} 不是数字`));
/** An order as a strategy writes it: contracts, or for spot the coin; the price is of one coin. What
 * is wrong with it is said to the strategy, in the owner's words. */
export const OkxOrder = z.strictObject(
  {
    instrument: z.string(or(NO_PRODUCT)),
    side: z.enum(["buy", "sell"], or("side 只能是 buy 或 sell")),
    size: Amount("size"),
    price: Amount("price"),
    margin: z.enum(["cross", "isolated"], "margin 只能是 cross 或 isolated").optional(),
    fill: z.enum(["partial", "all"], "fill 只能是 partial 或 all").optional(),
  },
  {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return "an order is an object";
      const legs = issue.keys.includes("legs");
      return legs ? "OKX 不能把几条腿当一张单成交，一次只能提一条" : NEEDS;
    },
  },
);

/** The order as a strategy wrote it, read once more where it is written out: a test or another caller
 * may come here without the engine having read it. */
function read({ kind, order }: Intent) {
  const said = OkxOrder.safeParse(order);
  if (!said.success) throw new Refused(said.error.issues[0]!.message);
  const { instrument, side, margin, fill } = said.data;
  const found = readInstrument(instrument);
  if (found === null) throw new Refused(NO_PRODUCT);
  if (found.product.kind === "spot" && (kind === "open") !== (side === "buy"))
    throw new Refused("现货只能买入开仓、卖出平仓");
  if (found.product.kind === "spot" && margin !== undefined) throw new Refused("现货不能选 margin");
  if (found.product.kind === "option" && margin === "isolated" && kind === "open" && side === "buy")
    throw new Refused("OKX 的逐仓不能买入期权");
  const amounts = { size: number(order, "size"), price: number(order, "price") };
  return { instrument, side, margin, fill, ...found, ...amounts } as const;
}

/** The instrument by OKX's own definition, once the order fits it. */
function fitting(intent: Intent, data: PreTradeData): Row {
  const { instrument, product, size, price } = read(intent);
  const [code, row] = first(data.instrument);
  if (code !== "0" || row.instId !== instrument) throw new Refused(`OKX 没有 ${instrument}`);
  if (row.instType !== TYPES[product.kind])
    throw new Refused(`OKX 说 ${instrument} 是 ${row.instType}，和名字对不上`);
  if (product.kind !== "spot" && row.settleCcy !== product.settles)
    throw new Refused(`OKX 说 ${instrument} 用 ${row.settleCcy} 结算，和名字对不上`);
  if (row.state !== "live") throw new Refused(`${instrument} 现在不能交易`);
  if (size.lt(row.minSz) || !size.mod(row.lotSz).isZero())
    throw new Refused(`数量要是 ${row.lotSz} 的倍数，至少 ${row.minSz}`);
  // OKX rounds a price that is off the tick; then it would trade at another than was signed.
  if (!price.mod(row.tickSz).isZero()) throw new Refused(`价格要是 ${row.tickSz} 的倍数`);
  return row;
}

/** What the account's settings ask for: whether on margin, and how the position is named. */
function settings(
  intent: Intent,
  data: PreTradeData,
): Pick<Body, "tdMode" | "posSide" | "reduceOnly"> {
  const { product, side, margin } = read(intent);
  const tdMode = margin ?? "cross";
  const [code, row] = first(data.account);
  const mode = String(row.acctLv ?? "");
  if (code !== "0" || !mode) throw new Refused("OKX 没有说明账户的设置");
  if (product.kind === "spot")
    return { tdMode: [SPOT_MODE, FUTURES_MODE].includes(mode) ? "cash" : "cross" };
  if (product.kind === "option") {
    if (row.opAuth === "0") throw new Refused("这个 OKX 账户还没有开通期权交易");
    if (mode !== SPOT_MODE) return { tdMode };
    if (margin !== undefined) throw new Refused("这个 OKX 账户是现货模式，不能选 margin");
    return { tdMode: "cash" };
  }
  if (mode === SPOT_MODE) throw new Refused("这个 OKX 账户是现货模式，不能交易合约");
  if (row.posMode === "long_short_mode")
    return {
      tdMode,
      posSide: (intent.kind === "open") === (side === "buy") ? "long" : "short",
    };
  // OKX takes reduceOnly in these modes only; elsewhere the position is checked before sending.
  const reduces = intent.kind === "close" && [FUTURES_MODE, MULTI_CURRENCY].includes(mode);
  return { tdMode, ...(reduces && { reduceOnly: true }) };
}

const trader: Trader = {
  idleDays: 14,

  buildPreTradeQueries(intent) {
    const { instrument, product } = read(intent);
    const family = instrument.split("-").slice(0, 2).join("-");
    const query = {
      ...{ instType: TYPES[product.kind], instId: instrument },
      ...(product.kind !== "spot" && { instFamily: family }),
    };
    return {
      instrument: { path: "/api/v5/public/instruments", query },
      account: { path: "/api/v5/account/config", query: {} },
    };
  },

  buildOrderRequest(intent, orderId, data) {
    const { instrument, side, size, price, fill } = read(intent);
    fitting(intent, data);
    const { tdMode, ...more } = settings(intent, data);
    const body: Body = {
      ...{ instId: instrument, tdMode, clOrdId: orderId, side },
      ordType: fill === "all" ? "fok" : "ioc",
      ...{ px: plain(price), sz: plain(size), ...more },
    };
    return { method: "POST", url: ORDER_URL, body: JSON.stringify(body) };
  },

  estimateOrder(request, data) {
    const { instId, side, px, sz } = bodyOf(request);
    const { product, priceCoin } = readInstrument(instId)!;
    const [, row] = first(data.instrument);
    const total = (coins: Decimal): [string, string] => [
      "合计",
      `${side === "buy" ? "不超过" : "不少于"} ${plain(coins.mul(px))} ${priceCoin}，不含手续费`,
    ];
    if (product.kind === "spot") return [total(new Decimal(sz))];
    const worth = new Decimal(sz).mul(row.ctVal).mul(row.ctMult);
    if (row.ctValCcy === product.coin)
      return [["折合", `${plain(worth)} ${product.coin}`], total(worth)];
    // A contract of so many dollars: how much coin that is goes by the price.
    const coins = plain(worth.div(px).toSignificantDigits(6));
    return [
      [
        "折合",
        `${plain(worth)} ${row.ctValCcy}，按这个价格约 ${coins} ${product.coin}，不含手续费`,
      ],
    ];
  },

  parseSubmitResult(answer) {
    const [code, row] = first(answer);
    const inner = String(row.sCode ?? "");
    if (code === "0" && inner === "0") return { kind: "accepted" };
    const said = inner === "" || inner === "0" ? code : inner;
    const words = row.sMsg || (answer as Answer | null)?.msg || "";
    const reason = Object.hasOwn(REFUSED, said)
      ? `${REFUSED[said]}（OKX ${said}）`
      : said && `OKX ${said} ${words}`.trim();
    if (said === EXPIRED) return { kind: "expired", reason };
    if (said === "" || said === "0" || NOT_FINISHED.includes(said))
      return { kind: "unknown", reason };
    return { kind: "refused", reason };
  },

  buildOrderStatusQuery(request) {
    const { instId, clOrdId } = bodyOf(request);
    return { path: ORDER_PATH, query: { instId, clOrdId } };
  },

  parseOrderStatus(answer) {
    const [code, row] = first(answer);
    if (code === NO_SUCH_ORDER) return { kind: "notFound" };
    if (code !== "0" || !row.state) return { kind: "unknown" };
    const ended = ["canceled", "mmp_canceled"].includes(row.state);
    const filled = new Decimal(row.accFillSz || 0);
    if ((ended || row.state === "filled") && filled.gt(0))
      return {
        kind: "filled",
        price: plain(new Decimal(row.avgPx || 0)),
        size: plain(filled),
      };
    return { kind: ended ? "canceled" : "live" };
  },

  calculatePositionChange(request) {
    const { side, sz } = bodyOf(request);
    return new Decimal(sz).mul(side === "buy" ? 1 : -1);
  },

  buildPositionQuery(request) {
    const { instId } = bodyOf(request);
    const { product } = readInstrument(instId)!;
    return product.kind === "spot"
      ? { path: "/api/v5/account/balance", query: { ccy: product.coin } }
      : { path: "/api/v5/account/positions", query: { instId } };
  },

  parsePosition(request, answer) {
    const { instId, tdMode, posSide } = bodyOf(request);
    const { product } = readInstrument(instId)!;
    const [code, row] = first(answer);
    if (code !== "0") return null;
    if (product.kind === "spot") {
      if (!Array.isArray(row.details)) return null;
      const coin = (row.details as Row[]).find((d) => d.ccy === product.coin);
      return new Decimal(coin?.availBal || 0);
    }
    // Held isolated and held cross are two positions; an order closes only its own kind.
    const isolated = tdMode === "isolated";
    const sizes = (answer as Answer)
      .data!.filter((r) => r.instId === instId && (!posSide || r.posSide === posSide))
      .filter((r) => (r.mgnMode === "isolated") === isolated)
      .map((r) => {
        const size = new Decimal(r.pos || 0);
        return r.posSide === "short" ? size.abs().neg() : size;
      });
    return Decimal.sum(0, ...sizes);
  },

  parseRead(answer) {
    const { code, msg, data } = (answer ?? {}) as Answer;
    if (String(code) !== "0" || !Array.isArray(data))
      throw new Refused(`OKX 没有给出数据：${code ?? "看不懂它的回答"} ${msg ?? ""}`.trim());
    return data;
  },

  parseKeyInfo(answer) {
    const [code, row] = first(answer);
    if (Object.hasOwn(DEAD, code)) return { kind: "refused", reason: DEAD[code]! };
    // A clock that is off, too many requests, OKX being busy: that says nothing of the key.
    if (code !== "0" || !row.uid) return { kind: "unknown", reason: code };
    const words: Record<string, string> = { read_only: "read" };
    const given = String(row.perm ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    return {
      kind: "known",
      account: String(row.uid),
      // A permission not known here counts, so a key that may do more is seen as such.
      can: [...new Set(["read", ...given.map((p) => words[p] ?? p)])].sort(),
      bound: Boolean(String(row.ip ?? "").trim()),
      label: String(row.label ?? ""),
    };
  },
};

export const format: Signer & Trader = { ...signer, ...trader };
