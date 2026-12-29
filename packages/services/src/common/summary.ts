// An order in words. What an order is comes from the request that is signed (see sign.ts); how
// that is said is here, the same for every exchange, for the phone and for the engine's messages.

export type Product =
  | {
      kind: "option";
      coin: string;
      settles: string;
      right: "call" | "put";
      strike: string;
      expires: string;
    }
  | { kind: "future"; coin: string; quote: string; settles: string; expires: string }
  | { kind: "swap"; coin: string; quote: string; settles: string }
  | { kind: "spot"; coin: string };

export interface OrderSummary {
  side: "buy" | "sell";
  product: Product;
  /** Contracts, or for spot the coin itself. */
  size: string;
  /** The worst price it may fill at, for one whole coin, and the coin it is in. */
  price: string;
  priceCoin: string;
  /** Everything else the request says, in words. */
  terms: string[];
}

const SIDE = { buy: "买入", sell: "卖出" };

/** 95000.5 as 95,000.5. */
export function grouped(number: string): string {
  const [whole = "", part] = number.split(".");
  const spaced = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  return part === undefined ? spaced : `${spaced}.${part}`;
}

function day(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${y} 年 ${m} 月 ${d} 日到期`;
}

/** What is traded, without the day it ends. */
function nameOf(p: Product): string[] {
  if (p.kind === "spot") return [`${p.coin} 现货`];
  if (p.kind === "option")
    return [
      `${p.coin} ${p.right === "call" ? "看涨" : "看跌"}期权`,
      ...(p.settles === p.coin ? [] : [`${p.settles} 结算`]),
      `行权价 ${grouped(p.strike)}`,
    ];
  return [
    `${p.coin}/${p.quote} ${p.kind === "swap" ? "永续" : "交割"}合约`,
    ...(p.settles === p.quote ? [] : [`${p.settles} 结算`]),
  ];
}
const endOf = (p: Product): string[] => ("expires" in p ? [day(p.expires)] : []);

export const sizeOf = ({ product, size }: Pick<OrderSummary, "product" | "size">): string =>
  `${grouped(size)} ${product.kind === "spot" ? product.coin : "张"}`;

export const titleOf = (s: OrderSummary | null): string =>
  s === null
    ? "看不懂的订单"
    : `${SIDE[s.side]} ${[...nameOf(s.product), ...endOf(s.product), sizeOf(s)].join("，")}`;

export const priceOf = (s: OrderSummary): string =>
  `每 ${s.product.coin} ${s.side === "buy" ? "不高于" : "不低于"} ${grouped(s.price)} ${s.priceCoin}`;

/** What is done and how much, and beneath it with what: for the page where it is signed. */
export const headOf = (s: OrderSummary): { does: string; what: string[] } => ({
  does: `${SIDE[s.side]} ${sizeOf(s)}`,
  what: [nameOf(s.product).join("，"), ...endOf(s.product)],
});

/** A fill, for the owner: at what price, and how much of it when that is not all. */
export function fillOf(of: OrderSummary, { price, size }: { price: string; size: string }): string {
  const { product, priceCoin, size: wanted } = of;
  const part = Number(size) < Number(wanted) ? `（只成交了 ${sizeOf({ product, size })}）` : "";
  return `均价 ${price} ${priceCoin}${part}`;
}

/** The same as short lines, for a message. */
export const linesOf = (s: OrderSummary): string[] => [
  `${SIDE[s.side]} ${nameOf(s.product).join("，")}`,
  ...endOf(s.product),
  `${sizeOf(s)}，${priceOf(s)}`,
];
