import type {
  Signer,
  ExchangeKey,
  OrderRequest,
  SignedOrderRequest,
  SignedQuery,
} from "../common/signer.ts";
import type { Product } from "../common/summary.ts";
import { urlOf } from "../common/urls.ts";

const HOST = "https://www.okx.com";
export const ORDER_PATH = "/api/v5/trade/order";
export const ORDER_URL = HOST + ORDER_PATH;
const SECONDS = 30;
/** What is said of a key when OKX does not accept one part of it. */
export const KEY_WRONG = {
  key: "OKX 找不到这把密钥，可能填错了，或已经删除",
  secret: "Secret Key 不对",
  passphrase: "Passphrase 不对",
};

const COIN = "([A-Z0-9]+)";
/** Settled in the coin itself, in the quote, or (USD_UM) in USD although it is named after it. */
const FAMILY = `${COIN}-(USD|USDT|USDC|USD_UM)`;
const DAY = String.raw`(\d{2})(\d{2})(\d{2})`;
const OPTION = new RegExp(String.raw`^${FAMILY}-${DAY}-(\d+(?:\.\d+)?)-([CP])$`);
const FUTURE = new RegExp(`^${FAMILY}-${DAY}$`);
const SWAP = new RegExp(`^${FAMILY}-SWAP$`);
const SPOT = new RegExp(`^${COIN}-${COIN}$`);

/** What OKX's name of an instrument says it is, and the coin its price is in. */
export function readInstrument(name: string): { product: Product; priceCoin: string } | null {
  const family = (coin: string, named: string) => {
    const quote = named === "USD_UM" ? "USD" : named;
    return { coin, quote, settles: named === "USD" ? coin : quote };
  };
  let m = OPTION.exec(name);
  if (m) {
    const [, coin, named, y, mo, d, strike, right] = m as unknown as string[];
    const { settles } = family(coin!, named!);
    const kind = right === "C" ? "call" : "put";
    const product: Product = {
      ...{ kind: "option", coin: coin!, settles, right: kind, strike: strike! },
      expires: `20${y}-${mo}-${d}`,
    };
    return { product, priceCoin: settles };
  }
  m = FUTURE.exec(name);
  if (m) {
    const [, coin, named, y, mo, d] = m as unknown as string[];
    const f = family(coin!, named!);
    return {
      product: { kind: "future", ...f, expires: `20${y}-${mo}-${d}` },
      priceCoin: f.quote,
    };
  }
  m = SWAP.exec(name);
  if (m) {
    const f = family(m[1]!, m[2]!);
    return { product: { kind: "swap", ...f }, priceCoin: f.quote };
  }
  m = SPOT.exec(name);
  return m && { product: { kind: "spot", coin: m[1]! }, priceCoin: m[2]! };
}

const AMOUNT = /^(?!0+(\.0+)?$)\d+(\.\d+)?$/;
const MARGIN: Record<string, string> = {
  cash: "不用保证金",
  cross: "全仓保证金",
  isolated: "逐仓保证金",
};
const FILLS: Record<string, string> = {
  ioc: "立即成交，剩下的取消",
  fok: "立即全部成交，否则全部取消",
};
const POSITION: Record<string, string> = {
  "buy long": "开多",
  "sell long": "平多",
  "sell short": "开空",
  "buy short": "平空",
};

function summarizeOrder({ method, url, body }: OrderRequest) {
  let said: unknown;
  try {
    said = JSON.parse(body);
  } catch {
    return null;
  }
  // Written the one way we write it: a field given twice would be read by OKX who knows how.
  if (method !== "POST" || url !== ORDER_URL || JSON.stringify(said) !== body) return null;
  if (typeof said !== "object" || said === null) return null;
  const { instId, tdMode, clOrdId, side, ordType, px, sz, posSide, reduceOnly, ...more } =
    said as Record<string, unknown>;
  if (Object.keys(more).length) return null;
  const found = typeof instId === "string" ? readInstrument(instId) : null;
  const id = typeof clOrdId === "string" && /^[a-zA-Z0-9]{1,32}$/.test(clOrdId);
  if (found === null || !id) return null;
  if (typeof ordType !== "string" || !Object.hasOwn(FILLS, ordType)) return null;
  if (side !== "buy" && side !== "sell") return null;
  if (typeof px !== "string" || typeof sz !== "string") return null;
  if (!AMOUNT.test(px) || !AMOUNT.test(sz)) return null;
  if (typeof tdMode !== "string" || !Object.hasOwn(MARGIN, tdMode)) return null;
  const terms = [FILLS[ordType]!, MARGIN[tdMode]!];
  if (posSide !== undefined) {
    const what = typeof posSide === "string" ? POSITION[`${side} ${posSide}`] : undefined;
    if (what === undefined) return null;
    terms.push(what);
  }
  if (reduceOnly !== undefined) {
    if (reduceOnly !== true) return null;
    terms.push("只减仓，不会反向开仓");
  }
  return { side, ...found, size: sz, price: px, terms } as const;
}

const bytes = (text: string) => new TextEncoder().encode(text);
async function hmac(secret: string, message: string): Promise<string> {
  const how = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", bytes(secret), how, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(message)));
  return btoa(String.fromCharCode(...mac));
}

const signed = async (
  key: ExchangeKey,
  at: string,
  method: string,
  url: string,
  body: string,
): Promise<Record<string, string>> => ({
  "OK-ACCESS-KEY": key.key!,
  "OK-ACCESS-SIGN": await hmac(key.secret!, at + method + url.slice(HOST.length) + body),
  "OK-ACCESS-TIMESTAMP": at,
  "OK-ACCESS-PASSPHRASE": key.passphrase!,
});

const HOSTS = { "/api/v5/": HOST };
/** OKX does not process an order after this moment, whatever became of the answer. */
const deadline = (at: string): string => String(Date.parse(at) + SECONDS * 1000);
const HEADERS = ["OK-ACCESS-KEY", "OK-ACCESS-SIGN", "OK-ACCESS-TIMESTAMP", "OK-ACCESS-PASSPHRASE"];

const FIELDS = [
  { name: "key", label: "API Key", wrong: KEY_WRONG.key },
  { name: "secret", label: "Secret Key", wrong: KEY_WRONG.secret },
  { name: "passphrase", label: "Passphrase", wrong: KEY_WRONG.passphrase },
];

export const okx = {
  name: "OKX",
  secrets: {
    read: { title: "OKX 只读密钥", signing: "auto", fields: FIELDS },
    trade: { title: "OKX 交易密钥", signing: "manual", fields: FIELDS },
  },
  hosts: HOSTS,
  publicPaths: ["/api/v5/public", "/api/v5/market"],
  // What the account holds and did. Left out are deposit addresses, sub-accounts, borrowing and what
  // only prepares a change.
  privatePaths: [
    ...["balance", "positions", "positions-history", "account-position-risk", "risk-state"].map(
      (name) => `/api/v5/account/${name}`,
    ),
    ...["config", "instruments", "leverage-info", "greeks", "trade-fee"].map(
      (name) => `/api/v5/account/${name}`,
    ),
    ...["max-size", "max-avail-size", "bills", "bills-archive"].map(
      (name) => `/api/v5/account/${name}`,
    ),
    ORDER_PATH,
    ...["orders-pending", "orders-history", "orders-history-archive", "fills", "fills-history"].map(
      (name) => `/api/v5/trade/${name}`,
    ),
  ],
  demoHeaders: { "x-simulated-trading": "1" },
  signatureSeconds: SECONDS,

  buildKeyInfoQuery: () => ({ path: "/api/v5/account/config", query: {} }),
  summarizeOrder,
  async signOrder({ method, url, body }, key, at): Promise<SignedOrderRequest> {
    const headers = await signed(key, at, method, url, body);
    return { method, url, headers: { ...headers, expTime: deadline(at) }, body };
  },
  async signQuery(query, key, at): Promise<SignedQuery> {
    const url = urlOf(HOSTS, query);
    return { method: "GET", url, headers: await signed(key, at, "GET", url, "") };
  },
  readSigner(what, given, at) {
    const order = "body" in what;
    const wanted = order ? what : { method: "GET", url: urlOf(HOSTS, what) };
    const { headers, ...rest } = (given ?? {}) as { headers?: Record<string, unknown> };
    const same = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
      Object.keys(a).sort().join() === Object.keys(b).sort().join() &&
      Object.keys(a).every((k) => a[k] === b[k]);
    if (typeof headers !== "object" || headers === null || !same(rest, { ...wanted })) return null;
    const names = order ? [...HEADERS, "expTime"] : HEADERS;
    if (Object.keys(headers).sort().join() !== [...names].sort().join()) return null;
    if (Object.values(headers).some((v) => typeof v !== "string")) return null;
    if (headers["OK-ACCESS-TIMESTAMP"] !== at) return null;
    if (order && headers.expTime !== deadline(at)) return null;
    return headers["OK-ACCESS-KEY"] as string;
  },
} as const satisfies Signer;
