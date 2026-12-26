// A stand-in for the public sites the strategies here read: Deribit, and the Fear & Greed index.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** Deribit's name of the option that ends so many days from now. */
export function optionIn(days: number, strike: number, right: "C" | "P", now = Date.now()): string {
  const day = new Date(now + days * DAY);
  const date = `${day.getUTCDate()}${MONTHS[day.getUTCMonth()]}${`${day.getUTCFullYear()}`.slice(2)}`;
  return `BTC-${date}-${strike}-${right}`;
}

export class Figures {
  /** The price at any time, and the volatility in percent; null: Deribit does not answer. */
  price: (at: number) => number = () => 100_000;
  volatility: ((at: number) => number) | null = () => 50;
  mood: [value: number, name: string] | null = [40, "Fear"];
  /** How far the bids of all options stand above their asks. */
  crossed = -0.002;
  readonly #now: () => number;
  constructor(now: () => number) {
    this.#now = now;
  }

  /** Null for what is none of its own. */
  get(full: string): [answer: unknown, status?: number] | null {
    const url = new URL(full, "http://figures");
    const q = url.searchParams;
    if (url.pathname === "/fng/") {
      if (this.mood === null) return [{}, 503];
      const [value, value_classification] = this.mood;
      return [{ data: [{ value: String(value), value_classification }] }];
    }
    const [, what] = /^\/api\/v2\/public\/(\w+)$/.exec(url.pathname) ?? [];
    if (what === undefined) return null;
    if (what === "get_tradingview_chart_data") return [{ result: this.#candles(q) }];
    if (what === "get_volatility_index_data")
      return this.volatility ? [{ result: this.#volatilities(q, this.volatility) }] : [{}, 503];
    const options = this.#options();
    if (what === "get_instruments") return [{ result: options }];
    if (what === "get_book_summary_by_currency")
      return [
        {
          result: options.map((o) => ({
            instrument_name: o.instrument_name,
            ask_price: 0.05,
            bid_price: Number((0.05 + this.crossed).toFixed(4)),
          })),
        },
      ];
    const option = options.find((o) => o.instrument_name === q.get("instrument_name"));
    if (what !== "ticker" || !option)
      return [{ error: { code: -32602, message: "Invalid params" } }, 400];
    // Roughly what a delta is: half at the money, less the farther out.
    const call = 0.5 + ((this.price(this.#now()) - option.strike) / 100_000) * 2;
    return [{ result: { greeks: { delta: option.option_type === "call" ? call : call - 1 } } }];
  }

  #options() {
    return [3, 10, 60].flatMap((days) =>
      Array.from({ length: 21 }, (_, i) => 80_000 + i * 2000).flatMap((strike) =>
        (["C", "P"] as const).map((right) => ({
          ...{ instrument_name: optionIn(days, strike, right, this.#now()), strike },
          ...{ option_type: right === "C" ? "call" : "put", settlement_currency: "BTC" },
          ...{ is_active: true, contract_size: 1, min_trade_amount: 0.1 },
          expiration_timestamp: Math.floor(this.#now() / DAY + days) * DAY + 8 * HOUR,
        })),
      ),
    );
  }
  /** At most so many hours, the last ones, as Deribit gives them. */
  #hours(q: URLSearchParams, most: number): number[] {
    const [from, to] = [Number(q.get("start_timestamp")), Number(q.get("end_timestamp"))];
    const last = Math.floor(Math.min(to, this.#now()) / HOUR);
    const first = Math.max(Math.ceil(from / HOUR), last - most + 1);
    return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * HOUR);
  }
  #candles(q: URLSearchParams): object {
    const ticks = this.#hours(q, 5000);
    const close = ticks.map((at) => this.price(Math.min(at + HOUR, this.#now())));
    return { ticks, open: ticks.map((at) => this.price(at)), close, status: "ok" };
  }
  #volatilities(q: URLSearchParams, of: (at: number) => number): object {
    return { data: this.#hours(q, 1000).map((at) => [at, of(at), of(at), of(at), of(at)]) };
  }
}
