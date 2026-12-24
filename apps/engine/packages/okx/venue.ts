// OKX, options only: one leg, filled at once or canceled (immediate-or-cancel).
//
// An order is {instrument, side, size, price}, the price of one coin's worth in that coin. Only
// options settled in their own coin: then what is paid, lost and held is all in it. Several legs are
// refused: OKX's order endpoint cannot fill them as one.
import Decimal from "decimal.js";

type Row = Record<string, any>;
interface Answer {
  code?: string;
  msg?: string;
  data?: Row[];
}
interface Order {
  instrument: string;
  side: "buy" | "sell";
  size: string;
  price: string;
}
type Facts = Record<"instrument" | "account" | "balance", Answer>;

const SIDES: Record<string, string> = { buy: "买入", sell: "卖出" };
const RIGHTS: Record<string, string> = { C: "看涨", P: "看跌" };
// "The service did not finish": the order may or may not exist.
const NOT_FINISHED = ["50001", "50004", "50013", "50026"];
const EXPIRED = "50102";
const NO_SUCH_ORDER = "51603";
// What OKX answers for a key that can never be used here.
const DEAD: Record<string, string> = {
  "50007": "OKX 冻结了这个账户",
  "50008": "OKX 说这个账户不存在",
  "50100": "OKX 冻结了这把密钥",
  "50101": "这把密钥不是实盘的",
  "50105": "OKX 说密钥的口令不对",
  "50110": "密钥绑定的 IP 不是引擎的出口 IP",
  "50111": "OKX 不认识这把密钥",
  "50113": "OKX 说密钥的 Secret 不对",
  "50119": "OKX 说这把密钥不存在",
  "50120": "OKX 说这把密钥没有读取权限",
};
// What a person has to know of the refusals met most; the rest are shown in OKX's own words.
const REFUSED: Record<string, string> = {
  "50011": "请求太频繁",
  "51008": "余额不足",
  "51010": "账户模式不支持这种订单",
  "51020": "数量低于最小下单量",
};

function number(order: Row, name: string): Decimal {
  let value: Decimal;
  try {
    value = new Decimal(order[name]);
  } catch {
    throw new Error(`${name} 不是数字`);
  }
  if (!value.isFinite() || value.lte(0)) throw new Error(`${name} 要大于 0`);
  return value;
}

function read(order: Order) {
  if ("legs" in order) throw new Error("OKX 不能把几条腿当一张单成交，一次只能提一条");
  if (Object.keys(order).sort().join() !== "instrument,price,side,size")
    throw new Error("订单要正好有 instrument、side、size、price");
  const [coin = "", quote = "", day = "", strike = "", right = "", ...more] = String(
    order.instrument,
  ).split("-");
  if (more.length || !(right in RIGHTS))
    throw new Error("只支持期权，比如 BTC-USD-270108-100000-C");
  if (!(order.side in SIDES)) throw new Error("side 只能是 buy 或 sell");
  const name = `${coin} ${Number(strike).toLocaleString("en-US")} ${RIGHTS[right]} ${Number(day.slice(2, 4))} 月 ${Number(day.slice(4, 6))} 日`;
  return {
    ...{ coin, right, name, family: `${coin}-${quote}` },
    ...{ strike: new Decimal(strike), size: number(order, "size"), price: number(order, "price") },
  };
}

function first(answer: Answer): [code: string, row: Row] {
  const row = Array.isArray(answer?.data) ? answer.data[0] : undefined;
  return [String(answer?.code ?? ""), row ?? {}];
}
const plain = (value: Decimal.Value): string => new Decimal(value).toFixed();

export function needs(order: Order) {
  const { family } = read(order);
  const query = { instType: "OPTION", instId: order.instrument, instFamily: family };
  return {
    instrument: { path: "/api/v5/public/instruments", query },
    account: { path: "/api/v5/account/config", query: {} },
    ...(order.side === "sell" && { balance: { path: "/api/v5/account/balance", query: {} } }),
  };
}

/** Whose key it is and what it may do, from /api/v5/account/config. */
export function readIdentity(answer: Answer) {
  const [code, row] = first(answer);
  if (code in DEAD) return { refused: DEAD[code] };
  // A clock that is off, too many requests, OKX being busy: that says nothing of the key.
  if (code !== "0" || !row.uid) return { unknown: code };
  const words: Record<string, string> = { read_only: "read" };
  const given = String(row.perm ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    account: row.uid,
    main: row.uid === row.mainUid,
    // A permission not known here counts, so a key that may do more is seen as such.
    can: [...new Set(["read", ...given.map((p) => words[p] ?? p)])].sort(),
    bound: Boolean(String(row.ip ?? "").trim()),
    label: String(row.label ?? ""),
  };
}

/** How the account takes options: spot mode (1) buys them for cash, the others cross. */
function tradeMode(facts: Facts): "cash" | "cross" {
  const [code, row] = first(facts.account);
  if (code !== "0" || !row.acctLv) throw new Error("OKX 没有说明账户的设置");
  if (row.opAuth === "0") throw new Error("这个 OKX 账户还没有开通期权交易");
  return row.acctLv === "1" ? "cash" : "cross";
}

/** The coin one contract stands for, once the order fits the instrument. */
function unitOf(order: Order, facts: Facts): Decimal {
  const { coin, size, price } = read(order);
  const [code, row] = first(facts.instrument);
  if (code !== "0" || row.instId !== order.instrument)
    throw new Error(`OKX 没有 ${order.instrument}`);
  if (row.state !== "live") throw new Error(`${order.instrument} 现在不能交易`);
  if (row.settleCcy !== coin)
    throw new Error(`${order.instrument} 不是用 ${coin} 结算的，只支持币本位期权`);
  if (size.lt(row.minSz) || !size.mod(row.lotSz).isZero())
    throw new Error(`数量要是 ${row.lotSz} 的倍数，至少 ${row.minSz}`);
  // OKX rounds a price that is off the tick; then it would trade at another than was signed.
  if (!price.mod(row.tickSz).isZero()) throw new Error(`价格要是 ${row.tickSz} 的倍数`);
  return new Decimal(row.ctVal).mul(row.ctMult);
}

export function describe(order: Order, facts: Facts) {
  const { coin, name, size, price } = read(order);
  const total = plain(price.mul(size).mul(unitOf(order, facts)));
  const [each, all] = order.side === "buy" ? ["不高于", "不超过"] : ["不低于", "不少于"];
  return {
    title: `${SIDES[order.side]} ${name} × ${plain(size)}`,
    legs: [{ side: order.side, name, size: plain(size), price: `${plain(price)} ${coin}` }],
    price: `每 ${coin} ${each} ${plain(price)} ${coin}，合计${all} ${total} ${coin}，不含手续费`,
  };
}

/** The account's equity in this coin, when that is all a loss could take. */
function allThereIs(coin: string, facts: Facts): Decimal {
  const [code, row] = first(facts.balance);
  if (code !== "0" || !Array.isArray(row.details))
    throw new Error("读不到账户权益，算不出最多亏多少");
  const details = row.details as Row[];
  const equity = new Decimal(details.find((d) => d.ccy === coin)?.eq || 0);
  if (equity.lte(0)) throw new Error(`账户里没有 ${coin}，不能卖出期权`);
  // Futures mode (2) margins each coin by itself; in the others every coin stands in.
  const others = details.some((d) => d.ccy !== coin && new Decimal(d.eqUsd || 0).gt(1));
  if (first(facts.account)[1].acctLv !== "2" && others)
    throw new Error(`账户里还有别的币一起做保证金，用 ${coin} 算不出最多亏多少`);
  return equity;
}

/** Without fees, and for a sale without taking off the premium it brings.
 *
 * Bought: what it cost. Sold call: it pays (S - K) / S of a coin per coin, always less than one, so
 * the size in coin bounds it. Sold put: K / S - 1 has no bound in coin as the price falls, so the
 * bound is all the account holds. */
export function maxLoss(order: Order, facts: Facts) {
  const { coin, right, size, price } = read(order);
  const notional = size.mul(unitOf(order, facts));
  if (order.side === "buy") return { amount: plain(notional.mul(price)), coin };
  if (tradeMode(facts) === "cash") throw new Error("现货模式的账户不能卖出期权");
  const equity = allThereIs(coin, facts);
  return { amount: plain(right === "C" ? notional : equity), coin };
}

export function change(order: Order): string {
  const { size } = read(order);
  return plain(order.side === "buy" ? size : size.neg());
}

export function request(order: Order, id: string, facts: Facts) {
  const { size, price } = read(order);
  const body = {
    instId: order.instrument,
    tdMode: tradeMode(facts),
    clOrdId: id,
    side: order.side,
    ordType: "ioc",
    px: plain(price),
    sz: plain(size),
  };
  return { method: "POST", path: "/api/v5/trade/order", body: JSON.stringify(body) };
}

export const lookup = (order: Order, id: string) => ({
  path: "/api/v5/trade/order",
  query: { instId: order.instrument, clOrdId: id },
});

export const position = (order: Order) => ({
  path: "/api/v5/account/positions",
  query: { instId: order.instrument },
});

export function held(order: Order, answer: Answer): string | null {
  if (first(answer)[0] !== "0") return null;
  const sizes = answer
    .data!.filter((row) => row.instId === order.instrument)
    .map((row) => {
      const size = new Decimal(row.pos || 0);
      return row.posSide === "short" ? size.abs().neg() : size;
    });
  return plain(Decimal.sum(0, ...sizes));
}

export function readSend(answer: Answer) {
  const [code, row] = first(answer);
  const inner = String(row.sCode ?? "");
  if (code === "0" && inner === "0") return { result: "taken", text: "" };
  const said = inner === "" || inner === "0" ? code : inner;
  const words = row.sMsg || answer?.msg || "";
  const text = REFUSED[said]
    ? `${REFUSED[said]}（OKX ${said}）`
    : said && `OKX ${said} ${words}`.trim();
  if (said === EXPIRED) return { result: "expired", text };
  if (said === "" || said === "0" || NOT_FINISHED.includes(said))
    return { result: "unknown", text };
  return { result: "refused", text };
}

export function readLookup(answer: Answer) {
  const [code, row] = first(answer);
  if (code === NO_SUCH_ORDER) return { result: "absent" };
  if (code !== "0" || !row.state) return { result: "unknown" };
  const ended = ["canceled", "mmp_canceled"].includes(row.state);
  const filled = new Decimal(row.accFillSz || 0);
  if ((ended || row.state === "filled") && filled.gt(0)) {
    const part = ended ? `（只成交了 ${plain(filled)} 张）` : "";
    const coin = String(row.instId ?? "").split("-")[0];
    return { result: "filled", fill: `均价 ${plain(row.avgPx || 0)} ${coin}${part}` };
  }
  return ended ? { result: "canceled", text: "这个价格没有人成交" } : { result: "live" };
}
