// Orders: from a strategy's proposal to the last word on it. An order goes by its own state. What is
// in it and how it is sent is for whoever follows it to say: nothing here knows an exchange.
//
// What holds here whatever happens: nothing is sent that the owner did not sign exactly; a signed
// request is sent once; no answer is never taken for a no. How much to risk is between the strategy and
// the owner: the platform works out no figure for it.
import { hashOf, hex, type Bytes } from "@sunshine/shared/bytes";
import { label } from "@sunshine/shared/machine";
import type { Message, ShownOrder } from "@sunshine/shared/records";
import type { OwnerRequest, Sealed } from "@sunshine/shared/requests";
import type {
  ExchangeKey,
  OrderStatus,
  SignedOrderRequest,
  SubmitResult,
} from "@sunshine/exchanges/request";
import type { Config } from "./config.ts";
import type { Keys } from "./keys.ts";
import type { Notices } from "./notify.ts";
import type { Seal } from "./seal.ts";
import type { Store } from "./store.ts";
import type { EndedOrder, Order, OrderData, Thing } from "./things.ts";
import {
  Bell,
  cut,
  iso,
  logger,
  messageOf,
  nameOf,
  NoAnswer,
  plus,
  Refused,
  sleep,
  Tasks,
} from "./util.ts";

const log = logger("engine.orders");
/** Has not ended yet. */
export const OPEN = ["waiting", "recorded", "sent", "checking", "resign"];
const AT_EXCHANGE = ["recorded", "sent", "checking"];
/** Seconds after which one that was signed and has not ended is worth a look by the owner. */
const OVERDUE = 120;
const UNSIGNED = ["waiting", "resign"];
/** The exchange's clock and ours may differ a little, and a request takes time to arrive. */
const MARGIN = 5;
const LONGEST_MINUTES = 24 * 60;
const KIND = { open: "开仓", close: "平仓" };
type Stored = Thing<"order">;
type SignOrder = Extract<OwnerRequest, { kind: "sign_order" }>;

/** What the owner signs, less what the engine adds to it. Nothing here looks into it. */
type Content = Pick<ShownOrder, "capability" | "request" | "position" | "estimate">;
interface Wanted {
  kind: "open" | "close";
  order: Order;
  why: string;
  minutes: number;
  content: Content;
  /** What it is, in one line, and in full. */
  title: string;
  lines: string[];
  /** How long a signature on it is valid. */
  signatureSeconds: number;
}
type Found = Exclude<OrderStatus, { kind: "filled" }> | { kind: "filled"; fill: string };
/** What an order calls on its way, by the state it is in. Kept in memory alone. */
export interface Callbacks {
  /** The key that signed; raises Refused with why the order is not to be sent. */
  check(signed: unknown, at: string, key: ExchangeKey | null): Promise<string>;
  /** Called once for each signature. */
  send(signed: SignedOrderRequest): Promise<SubmitResult>;
  /** Asks what became of it. */
  lookup(key: ExchangeKey | null): Promise<Found>;
  ended(result: EndedOrder): void;
}
/** What a capability has of the orders while a strategy calls it. */
export interface OrderTools {
  create(wanted: Wanted): Promise<string>;
  get(id: string): { kind: "open" | "close"; content: Content };
  on(id: string, callbacks: Callbacks): void;
}

/** The same, and how what came of the call is stored. */
interface OrderCall extends OrderTools {
  made(): string | null;
  store(): void;
  /** Only once it is stored. */
  follow(): void;
}
const ONE_AT_A_TIME = "上一张单还没有结束，一次只能有一张";
export const NO_KEY = "这个策略的密钥不能用了，先给它换一把";

const endOf = ({ id, state: result, data: { kind, order, fill } }: Stored): EndedOrder => ({
  ...{ id, kind, result, order, fill },
});

export class Orders {
  readonly #store: Store;
  readonly #config: Config;
  readonly #seal: Seal;
  readonly #notices: Notices;
  readonly #keys: Keys;
  readonly #callbacks = new Map<string, Callbacks>();
  /** Rings when an order is followed. */
  readonly #followed = new Bell();
  readonly #tasks = new Tasks("engine.orders");
  changed: () => void = () => {};

  constructor(store: Store, config: Config, seal: Seal, notices: Notices, keys: Keys) {
    this.#store = store;
    this.#config = config;
    this.#seal = seal;
    this.#notices = notices;
    this.#keys = keys;
  }

  /** The key it was proposed with, or another of that account once that one is gone. */
  async #reader(o: Stored): Promise<ExchangeKey | null> {
    const id = o.data.reader;
    const besides = new Set(id === null ? [] : [id]);
    return (
      (await this.#keys.readKey(id)) ?? (await this.#keys.readKey(this.#keys.another(id, besides)))
    );
  }

  /** Whether an order that has not ended is signed or looked up with this key. */
  needsKey(id: string): boolean {
    return this.#store
      .all("order", ...OPEN)
      .some((o) => id === o.data.reader || id === o.data.shown.key);
  }

  // A strategy proposes.

  live(strategy: string): Stored[] {
    return this.#store.all("order", ...OPEN).filter((o) => o.data.strategy === strategy);
  }
  #paused(strategy: string): boolean {
    return this.#store.get("opens_switch", strategy)?.state === "paused";
  }

  /** The orders as one call of a strategy has them: nothing of it counts before that call is stored. */
  call(strategy: string): OrderCall {
    let made: OrderData | null = null;
    const followed = new Map<string, Callbacks>();
    return {
      create: async (wanted) => {
        if (made !== null) throw new Refused(ONE_AT_A_TIME);
        made = await this.#prepare(strategy, wanted);
        return made.id;
      },
      get: (id) => {
        const data = made?.id === id ? made : this.#store.get("order", id)?.data;
        if (data?.strategy !== strategy) throw new Refused(`这个策略没有订单 ${id}`);
        return { kind: data.kind, content: data.shown };
      },
      on: (id, callbacks) => void followed.set(id, callbacks),
      made: () => made?.id ?? null,
      store: () => {
        if (made !== null) this.#create(made);
      },
      follow: () => {
        for (const [id, callbacks] of followed) this.#on(id, callbacks);
      },
    };
  }

  async #prepare(strategy: string, wanted: Wanted): Promise<OrderData> {
    const store = this.#store;
    const run = store.the("strategy_run", strategy);
    const { manifest, keys: chosen, version } = run.data;
    const { kind, order, content, title, lines, signatureSeconds } = wanted;
    const why = wanted.why.trim();
    if (run.state === "finishing") throw new Refused("策略正在下线，不能再提单");
    if (kind === "open" && this.#paused(strategy)) throw new Refused("已暂停开仓");
    if (this.live(strategy).length) throw new Refused(ONE_AT_A_TIME);
    if (!why || wanted.why.length > 400) throw new Refused("要写明理由，1 到 400 个字");
    if (this.#keys.problem(manifest, chosen)) throw new Refused(NO_KEY);
    const now = store.now();
    const keep = Math.min(Math.max(wanted.minutes || 0, 2), LONGEST_MINUTES);
    const id = String(store.next("order"));
    const trade = chosen.trade!;
    const shown: ShownOrder = {
      ...content,
      id,
      key: trade,
      account: this.#keys.accountName(trade),
      strategy: manifest.name,
      demo: this.#config.demo,
      expires_at: iso(plus(now, keep * 60)),
    };
    return {
      ...{ id, strategy, version, kind, order, why, shown, title, lines },
      reader: chosen.read,
      signature_seconds: signatureSeconds,
      hash: hex(await hashOf(shown)),
      created_at: iso(now),
      ...{ note: "", fill: "", window_ends: null, since: null, reminded: false },
    };
  }

  #create(made: OrderData): void {
    this.#store.tx(() => {
      const o = this.#store.create("order", made.id, made);
      this.report(o);
      this.#notices.say("order", {
        ...{ tone: "sign", what: `${KIND[made.kind]}待签名`, of: this.#name(o) },
        lines: made.lines,
        quote: { from: "策略的说明，平台没有核对", text: made.why },
        open: { label: "去签名", path: `/orders/${o.id}?sign=true` },
      });
    });
  }

  /** Goes on with an order from the state it is in. */
  #on(id: string, callbacks: Callbacks): void {
    const o = this.#store.get("order", id);
    if (o === null) return;
    if (!OPEN.includes(o.state)) return callbacks.ended(endOf(o));
    const first = !this.#callbacks.has(id);
    this.#callbacks.set(id, callbacks);
    this.#followed.ring();
    // Whatever sent it is gone with the engine before: it is looked up and never sent again.
    if (first && AT_EXCHANGE.includes(o.state)) this.#move(o, "RESTARTED");
  }

  #name(o: Stored): string {
    return this.#store.the("strategy_run", o.data.strategy).data.manifest.name;
  }

  report(o: Stored): void {
    const { strategy, version, kind, why, shown, hash, created_at, note, fill, window_ends } =
      o.data;
    const said = { strategy, version, kind, why, shown, hash, created_at, note, fill, window_ends };
    this.#store.report("order", { id: o.id, state: o.state, ...said });
  }

  /** Moves an order, reports it and runs what the move asks for that needs no waiting. */
  #move(
    o: Stored,
    event: string,
    guards: Record<string, boolean> = {},
    changes: Partial<OrderData> = {},
  ): string[] {
    const store = this.#store;
    const [before, effects] = store.tx(() => {
      const was = store.the("order", o.id).state;
      const found = store.move(o, event, guards, changes);
      if (found === null) return [was, null];
      this.report(o);
      this.#say(o, event, was, found);
      return [was, found];
    });
    if (effects === null) return [];
    if (before !== o.state) log.info(`order ${o.id}: ${before} -> ${o.state}`);
    if (effects.includes("query_exchange") || effects.includes("query_later")) this.#watch(o.id);
    this.changed();
    return effects;
  }

  #say(o: Stored, event: string, before: string, effects: string[]): void {
    const { title } = o.data;
    const kind = KIND[o.data.kind];
    const tell = (tone: Message["tone"], what: string, lines: string[] = []): void => {
      const path = `/orders/${o.id}`;
      this.#notices.say("order", {
        ...{ tone, what, of: this.#name(o), lines: [title, ...lines], quote: null },
        open:
          tone === "sign"
            ? { label: "去签名", path: `${path}?sign=true` }
            : { label: "看订单", path },
      });
    };
    if (effects.includes("ask_for_signature"))
      tell("sign", `${kind}要再签一次`, ["上一次没有成交"]);
    if (event === "EXPIRED" && before !== o.state)
      tell("bad", `${kind}单过期作废`, ["一直没有签名"]);
    if (event === "NO_ANSWER" && before !== o.state)
      tell("bad", `${kind}单还没有结果`, ["交易所没有回复。引擎在查询，不会重发"]);
    if (effects.includes("notify")) {
      const filled = o.state === "filled";
      if (filled) tell("good", `${kind}已成交`, [o.data.fill]);
      else tell("note", `${kind}没有成交`, [o.data.note]);
    }
    if (effects.includes("tell_owner_late"))
      tell("bad", `${kind}单一直没有结果`, ["请去交易所看一下。引擎不会重发"]);
    // Followed by nobody now, it says so to whoever follows it next.
    if (effects.includes("tell_strategy")) this.#callbacks.get(o.id)?.ended(endOf(o));
    if (!OPEN.includes(o.state)) this.#callbacks.delete(o.id);
  }

  // The owner signs.

  /** Records and sends what the phone signed. Returns why not, or an empty text. */
  async sign(request: SignOrder, sealed: Sealed | null): Promise<string> {
    const store = this.#store;
    let o = store.get("order", request.target);
    if (o === null) return "引擎没有这张订单";
    // Taken before a restart cut the answer off.
    if (o.data.signed_by === request.id) return "";
    if (!UNSIGNED.includes(o.state)) return `这张单现在是“${label("order", o.state)}”，不能签名`;
    if (request.hash !== o.data.hash) return "签名的内容和引擎的建议单不一样，没有发送";
    const callbacks = await this.#follower(o.id);
    if (!callbacks) return "策略还没有接上这张单，没有发送，请过一会儿再签";
    let signed: SignedOrderRequest;
    try {
      const bound = Uint8Array.fromHex(o.data.hash) as Bytes;
      signed = (await this.#seal.open(sealed!, bound)) as SignedOrderRequest;
    } catch {
      return "签名的内容打不开，没有发送";
    }
    let signer: string;
    try {
      signer = await callbacks.check(signed, request.signed_at, await this.#reader(o));
    } catch (e) {
      if (e instanceof Refused) return e.message;
      log.error(`order ${o.id}`, e);
      return "现在核对不了这张单，没有发送";
    }
    if (!this.#keys.signs(o.data.shown.key, signer))
      return "签名用的不是这个策略的交易密钥，没有发送";
    // Checking it took a while; it is judged as it is now, and nothing below waits.
    o = store.the("order", o.id);
    const signedAt = new Date(request.signed_at);
    const why = this.#refusal(o, signedAt);
    if (why) {
      this.#move(o, "SIGNED", { acceptable: false }, { note: why });
      return why;
    }
    const effects = this.#move(
      o,
      "SIGNED",
      { acceptable: true },
      {
        ...{ note: "", signed_by: request.id, since: iso(store.now()) },
        window_ends: iso(plus(signedAt, o.data.signature_seconds)),
      },
    );
    if (!effects.includes("send_request")) return "这张单已经不能签名";
    const recorded = o;
    void this.#tasks.run(`send ${o.id}`, () => this.#send(recorded, signed, callbacks));
    return "";
  }

  /** Just after a restart the strategy takes a moment to follow its order again. */
  async #follower(id: string): Promise<Callbacks | undefined> {
    const late = sleep(this.#config.pace.command, this.#tasks.signal).then(() => true);
    late.catch(() => {});
    for (;;) {
      const rung = this.#followed.next.then(() => false);
      const found = this.#callbacks.get(id);
      if (found || (await Promise.race([rung, late]))) return found;
    }
  }

  #refusal(o: Stored, signedAt: Date): string {
    const window = o.data.signature_seconds;
    const now = this.#store.now().getTime();
    if (this.#store.get("emergency_stop", "engine")?.state !== "normal")
      return "紧急停止中，引擎不发送订单";
    if (!this.#config.trading) return "引擎没有打开交易（TRADING_ENABLED）";
    if (Date.parse(o.data.shown.expires_at) - now < window * 1000)
      return `建议单的剩余时间不够 ${window} 秒`;
    if (Math.abs(now - signedAt.getTime()) > (window - MARGIN) * 1000)
      return "签名太旧了，请再签一次";
    if (o.data.kind === "open" && this.#paused(o.data.strategy)) return "这个策略暂停了开仓";
    return "";
  }

  async #send(o: Stored, signed: SignedOrderRequest, callbacks: Callbacks): Promise<void> {
    let result: SubmitResult = { kind: "unknown", reason: "" };
    try {
      result = await callbacks.send(signed);
    } catch (e) {
      // Whatever failed here, the request may have arrived.
      const what = e instanceof NoAnswer ? messageOf(e) : nameOf(e);
      log.warn(`order ${o.id}: no answer to sending that can be read: ${what}`);
    }
    this.#move(o, "SEND_DONE");
    switch (result.kind) {
      case "refused":
      case "expired":
        this.#move(
          o,
          "REFUSED",
          { signature_expired: result.kind === "expired" },
          { note: cut(result.reason, 200) },
        );
        return;
      case "accepted":
        this.#keys.answered(o.data.shown.key);
        await this.#look(o);
        if (o.state === "sent") this.#watch(o.id);
        return;
      case "unknown":
        this.#move(o, "NO_ANSWER");
        return;
      default:
        result satisfies never;
    }
  }

  // Looking an order up, never sending it again.

  /** Asks once what became of the order. */
  async #look(o: Stored): Promise<void> {
    const callbacks = this.#callbacks.get(o.id);
    if (!callbacks) return;
    // Read before asking: "not there" counts only when asked after the window had closed.
    const ends = Date.parse(o.data.window_ends!) + MARGIN * 1000;
    const closed = this.#store.now().getTime() > ends;
    let status: Found = { kind: "unknown" };
    try {
      status = await callbacks.lookup(await this.#reader(o));
    } catch (e) {
      log.warn(`order ${o.id}: looking it up failed: ${nameOf(e)}`);
    }
    // It may have moved while the exchange was asked, as at an emergency stop.
    o.state = this.#store.the("order", o.id).state;
    switch (status.kind) {
      case "filled":
        this.#move(o, "FILL_FOUND", {}, { fill: status.fill, note: "" });
        return;
      case "canceled":
        this.#move(o, "CANCEL_FOUND", {}, { note: "这个价格没有人成交" });
        return;
      case "notFound":
        if (o.state === "checking") this.#move(o, "NOT_FOUND", { request_window_closed: closed });
        else if (closed) this.#move(o, "NO_ANSWER");
        return;
      case "live":
      case "unknown":
        if (o.state === "checking") this.#move(o, "QUERY_FAILED");
        else if (closed) this.#move(o, "NO_ANSWER");
        return;
      default:
        status satisfies never;
    }
  }

  /** Keeps asking until the order has ended; one watcher per order. */
  #watch(id: string): void {
    const name = `watch ${id}`;
    if (this.#tasks.has(name)) return;
    void this.#tasks.run(name, async () => {
      for (;;) {
        await sleep(this.#config.pace.poll, this.#tasks.signal);
        const o = this.#store.get("order", id);
        if (o === null || (o.state !== "sent" && o.state !== "checking")) return;
        try {
          await this.#look(o);
        } catch (e) {
          if (this.#tasks.signal.aborted) return;
          log.error(`order ${id}`, e);
        }
      }
    });
  }

  // Everything else that ends an order.

  reject(id: string): string {
    const o = this.#store.get("order", id);
    if (o === null) return "引擎没有这张订单";
    const before = o.state;
    if (!this.#move(o, "REJECTED").length)
      return `这张单现在是“${label("order", before)}”，不能拒绝`;
    return "";
  }

  /** Takes back what fits and is not signed yet. How many it was. */
  withdraw(
    which: { strategy?: string; kind?: "open" | "close"; id?: string },
    why: string,
  ): number {
    const fits = (wanted: string | undefined, has: string): boolean =>
      wanted === undefined || wanted === has;
    const gone = this.#store
      .all("order", ...UNSIGNED)
      .filter(
        (o) =>
          fits(which.strategy, o.data.strategy) &&
          fits(which.kind, o.data.kind) &&
          fits(which.id, o.id),
      );
    for (const o of gone) this.#move(o, "WITHDRAWN", {}, { note: why });
    return gone.length;
  }

  stopped(): void {
    for (const o of this.#store.all("order", "recorded")) this.#move(o, "STOPPED");
  }

  /** Why the last signature was not taken no longer holds. */
  lifted(): void {
    for (const o of this.#store.all("order", ...UNSIGNED))
      if (o.data.note) {
        o.data.note = "";
        this.#store.save(o);
        this.report(o);
      }
  }

  /** Tells the owner, once for each order, of what was signed a while ago and has not ended: whatever
   * keeps it, only the exchange can say more. */
  remind(): void {
    const late = this.#store.now().getTime() - OVERDUE * 1000;
    for (const o of this.#store.all("order", ...AT_EXCHANGE))
      if (!o.data.reminded && Date.parse(o.data.since ?? "") <= late)
        this.#move(o, "OVERDUE", {}, { reminded: true });
  }

  expire(): void {
    const now = this.#store.now().getTime();
    for (const o of this.#store.all("order", ...UNSIGNED))
      if (Date.parse(o.data.shown.expires_at) <= now) this.#move(o, "EXPIRED");
  }

  stop(): Promise<void> {
    return this.#tasks.stop();
  }
}
