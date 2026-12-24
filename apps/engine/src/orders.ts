// Orders: from a strategy's proposal to the venue's last word.
//
// What holds here whatever happens: nothing is sent that the owner did not sign exactly; a signed
// request is sent once; no answer is never taken for a no. How much is the owner's to judge, so what
// an order can lose is in what is signed, worked out by the venue's package.
import { randomBytes } from "node:crypto";
import type { VenueKey } from "@sunshine/shared/algorithms";
import { hashOf, hex, type Bytes } from "@sunshine/shared/bytes";
import { label } from "@sunshine/shared/machine";
import { trades } from "@sunshine/shared/package";
import type { ShownOrder, VenueRequest } from "@sunshine/shared/records";
import type { OwnerRequest, Sealed } from "@sunshine/shared/requests";
import type { Config } from "./config.ts";
import type { Keys } from "./keys.ts";
import type { Notices } from "./notify.ts";
import { amount, plain } from "./number.ts";
import type { Seal } from "./seal.ts";
import type { Store } from "./store.ts";
import type { EndedOrder, Order, OrderData, Thing } from "./things.ts";
import {
  cut,
  Failed,
  Gone,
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
import type { GetVenue, Venue } from "./venue.ts";

const log = logger("engine.orders");
const OPEN = ["waiting", "recorded", "sent", "checking", "resign"];
const AT_VENUE = ["recorded", "sent", "checking"];
const UNSIGNED = ["waiting", "resign"];
/** The venue's clock and ours may differ a little, and a request takes time to arrive. */
const MARGIN = 5;
const LONGEST_MINUTES = 24 * 60;
type Stored = Thing<"order">;
type SignOrder = Extract<OwnerRequest, { kind: "sign_order" }>;

const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The most an order can lose, in the coin it is lost in. Without it there is no order. */
function lossOf(stated: unknown): string {
  if (object(stated) && /^[A-Z0-9]{2,10}$/.test(String(stated.coin))) {
    const value = amount(stated.amount);
    if (value !== null && value.gt(0)) return `${plain(value)} ${String(stated.coin)}`;
  }
  throw new Refused("算不出这张单最多亏多少，不能提");
}

export class Orders {
  readonly #store: Store;
  readonly #config: Config;
  readonly #seal: Seal;
  readonly #notices: Notices;
  readonly #keys: Keys;
  readonly #venue: GetVenue;
  readonly #venueVersion: GetVenue;
  readonly #tasks = new Tasks("engine.orders");
  /** Told when an order of a strategy ended. */
  ended: (strategy: string, order: EndedOrder) => void = () => {};
  changed: () => void = () => {};

  constructor(
    store: Store,
    config: Config,
    seal: Seal,
    notices: Notices,
    keys: Keys,
    venue: GetVenue,
    venueVersion: GetVenue,
  ) {
    this.#store = store;
    this.#config = config;
    this.#seal = seal;
    this.#notices = notices;
    this.#keys = keys;
    this.#venue = venue;
    this.#venueVersion = venueVersion;
  }

  /** The key it was proposed with, or another of that account once that one is gone. */
  async #reader(o: Stored): Promise<VenueKey | null> {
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

  /** Everything of an order but storing it. Raises Refused with why, for the strategy. */
  async prepare(
    strategy: string,
    kind: unknown,
    order: unknown,
    why: string,
    minutes: number,
  ): Promise<OrderData> {
    const store = this.#store;
    const { manifest, keys: chosen, version } = store.the("strategy_run", strategy).data;
    if (!trades(manifest)) throw new Refused("这个策略没有下单权限");
    if (kind !== "open" && kind !== "close") throw new Refused('kind is "open" or "close"');
    if (kind === "open" && this.#paused(strategy)) throw new Refused("已暂停开仓");
    if (this.live(strategy).length) throw new Refused("上一张单还没有结束，一次只能有一张");
    if (!why.trim() || why.length > 400) throw new Refused("要写明理由，1 到 400 个字");
    if (!object(order)) throw new Refused("an order is an object the venue package understands");
    if (this.#keys.problem(manifest, chosen))
      throw new Refused("这个策略的密钥不能用了，先给它换一把");
    const reader = await this.#keys.readKey(chosen.read);
    const trade = chosen.trade!;
    const at_venue = `sun${randomBytes(10).toString("hex")}`;
    let venue: Venue, request: unknown, described: Record<string, unknown>;
    let loss = "";
    let position = "开仓";
    try {
      venue = await this.#venue(manifest.venue);
      const facts: Record<string, unknown> = {};
      for (const [name, where] of Object.entries(await venue.askFor("needs", order)))
        facts[name] = await venue.look(where as Record<string, unknown>, reader);
      described = await venue.askFor("describe", order, facts);
      if (kind === "close") position = await this.#closes(venue, order, reader);
      else loss = lossOf(await venue.ask("maxLoss", order, facts));
      request = await venue.ask("request", order, at_venue, facts);
    } catch (e) {
      if (e instanceof NoAnswer || e instanceof Failed || e instanceof Gone)
        throw new Refused(`交易所没有回应：${messageOf(e).slice(0, 300)}`);
      throw e;
    }
    const problem = venue.requestProblem(request);
    if (problem !== null) throw new Refused(problem);
    const now = store.now();
    const keep = Math.min(Math.max(minutes || 0, 2), LONGEST_MINUTES);
    const id = String(store.next("order"));
    const shown: ShownOrder = {
      id,
      venue: venue.manifest.name,
      key: trade,
      account: this.#keys.accountName(trade),
      strategy: manifest.name,
      demo: this.#config.demo,
      algorithm: venue.manifest.algorithm,
      window: venue.window,
      title: cut(described.title, 120),
      legs: (described.legs as Record<string, unknown>[]).map((leg) => ({
        side: leg.side === "buy" ? "buy" : "sell",
        name: cut(leg.name, 120),
        size: cut(leg.size, 120),
        price: cut(leg.price, 120),
      })),
      price: cut(described.price, 120),
      loss,
      position,
      expires_at: iso(plus(now, keep * 60)),
      request: request as VenueRequest,
    };
    return {
      id,
      strategy,
      version,
      venue: venue.version,
      reader: chosen.read,
      kind,
      order,
      why: why.trim(),
      shown,
      hash: hex(await hashOf(shown)),
      created_at: iso(now),
      note: "",
      fill: "",
      window_ends: null,
      at_venue,
    };
  }

  /** What the position becomes. Raises when the order would do more than close it. */
  async #closes(venue: Venue, order: Order, reader: VenueKey | null): Promise<string> {
    const change = amount(await venue.ask("change", order));
    const answer = await venue.look(await venue.askFor("position", order), reader);
    const held = amount(await venue.ask("held", order, answer));
    if (change === null || held === null) throw new Refused("读不到现在的持仓");
    if (
      held.isZero() ||
      change.isZero() ||
      held.gt(0) === change.gt(0) ||
      change.abs().gt(held.abs())
    )
      throw new Refused(`平仓数量超过了现在的持仓（${plain(held)}）`);
    return `${plain(held)} → ${plain(held.plus(change))}`;
  }

  commit(prepared: OrderData): void {
    this.#store.tx(() => {
      const o = this.#store.create("order", prepared.id, prepared);
      this.report(o);
      const { shown, kind } = prepared;
      const loss = kind === "close" ? "" : `，最多亏 ${shown.loss}`;
      this.#notices.say(
        "order",
        `${this.#name(o)} 要下单：${shown.title}，${shown.price}${loss}。`,
        { page: `/orders/${o.id}?sign=true`, asks: true },
      );
    });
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
    if (effects.includes("query_venue") || effects.includes("query_later")) this.#watch(o.id);
    this.changed();
    return effects;
  }

  #say(o: Stored, event: string, before: string, effects: string[]): void {
    const title = `${this.#name(o)}：${o.data.shown.title}`;
    const page = `/orders/${o.id}`;
    if (effects.includes("ask_for_signature"))
      this.#notices.say("order", `${title}，没有成交，要再签一次。`, {
        page: `${page}?sign=true`,
        asks: true,
      });
    if (event === "EXPIRED" && before !== o.state)
      this.#notices.say("order", `${title}，没有签名，过期作废了`, { page });
    if (event === "NO_ANSWER" && before !== o.state)
      this.#notices.say("order", `${title}，发出后交易所没有回复。引擎在查询，不会重发`, { page });
    if (effects.includes("notify")) {
      const filled = o.state === "filled";
      const said = filled ? `已成交，${o.data.fill}` : "没有成交";
      const note = !filled && o.data.note ? `（${o.data.note}）` : "";
      this.#notices.say("order", `${title}，${said}${note}`, { page });
    }
    if (effects.includes("tell_strategy")) {
      const { kind, order, fill } = o.data;
      this.ended(o.data.strategy, { id: o.id, state: o.state, kind, order, fill });
    }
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
    let signed: Record<string, string>;
    try {
      const bound = Uint8Array.fromHex(o.data.hash) as Bytes;
      signed = (await this.#seal.open(sealed!, bound)) as Record<string, string>;
    } catch {
      return "签名的内容打不开，没有发送";
    }
    const venue = await this.#venueVersion(o.data.venue);
    const { algorithm } = venue;
    const fits =
      object(signed) &&
      Object.keys(signed).sort().join() === [...algorithm.headers].sort().join() &&
      Object.values(signed).every((v) => typeof v === "string");
    if (!fits || signed[algorithm.stamp] !== request.signed_at) return "签名的格式不对，没有发送";
    if (!this.#keys.signs(o.data.shown.key, signed[algorithm.id]!))
      return "签名用的不是这个策略的交易密钥，没有发送";
    if (o.data.kind === "close")
      try {
        await this.#closes(venue, o.data.order, await this.#reader(o));
      } catch (e) {
        log.warn(`order ${o.id}: ${messageOf(e)}`);
        return "现在的持仓和这张平仓单对不上，没有发送";
      }
    // Reading the position took a while; it is judged as it is now, and nothing below waits.
    o = store.the("order", o.id);
    const signedAt = new Date(request.signed_at);
    const why = this.#refusal(o, signedAt, venue.window);
    if (why) {
      this.#move(o, "SIGNED", { acceptable: false }, { note: why });
      return why;
    }
    const effects = this.#move(
      o,
      "SIGNED",
      { acceptable: true },
      { note: "", signed_by: request.id, window_ends: iso(plus(signedAt, venue.window)) },
    );
    if (!effects.includes("send_request")) return "这张单已经不能签名";
    const recorded = o;
    void this.#tasks.run(`send ${o.id}`, () =>
      this.#send(recorded, venue, signed, request.signed_at),
    );
    return "";
  }

  #refusal(o: Stored, signedAt: Date, window: number): string {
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

  async #send(o: Stored, venue: Venue, signed: Record<string, string>, at: string): Promise<void> {
    let answer: Record<string, unknown> = {};
    try {
      answer = await venue.askFor("readSend", await venue.send(o.data.shown.request, signed, at));
    } catch (e) {
      // Whatever failed here, the request may have arrived.
      const what = e instanceof NoAnswer ? messageOf(e) : nameOf(e);
      log.warn(`order ${o.id}: no answer to sending that can be read: ${what}`);
    }
    this.#move(o, "SEND_DONE");
    const { result } = answer;
    if (result === "refused" || result === "expired")
      this.#move(
        o,
        "REFUSED",
        { signature_expired: result === "expired" },
        { note: cut(answer.text, 200) },
      );
    else if (result === "taken") {
      await this.#look(o);
      if (o.state === "sent") this.#watch(o.id);
    } else this.#move(o, "NO_ANSWER");
  }

  // Looking an order up, never sending it again.

  /** Asks the venue once what became of the order. */
  async #look(o: Stored): Promise<void> {
    // Read before asking: "not there" counts only when asked after the window had closed.
    const ends = Date.parse(o.data.window_ends!) + MARGIN * 1000;
    const closed = this.#store.now().getTime() > ends;
    let found: Record<string, unknown> = {};
    try {
      const venue = await this.#venueVersion(o.data.venue);
      const where = await venue.askFor("lookup", o.data.order, o.data.at_venue);
      const raw = await venue.look(where, await this.#reader(o));
      found = await venue.askFor("readLookup", raw);
    } catch (e) {
      log.warn(`order ${o.id}: looking it up failed: ${nameOf(e)}`);
    }
    // It may have moved while the venue was asked, as at an emergency stop.
    o.state = this.#store.the("order", o.id).state;
    const { result } = found;
    if (result === "filled")
      this.#move(o, "FILL_FOUND", {}, { fill: cut(found.fill, 120), note: "" });
    else if (result === "canceled")
      this.#move(o, "CANCEL_FOUND", {}, { note: cut(found.text, 200) });
    else if (o.state === "checking") {
      if (result === "absent") this.#move(o, "NOT_FOUND", { request_window_closed: closed });
      else this.#move(o, "QUERY_FAILED");
    } else if (closed) this.#move(o, "NO_ANSWER");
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
    which: { strategy?: string; kind?: "open" | "close"; id?: string; venue?: string },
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
          fits(which.id, o.id) &&
          fits(which.venue, o.data.venue.split("@")[0]!),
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

  /** After a restart nothing is sent again: what may be at the venue is looked up. */
  restarted(): void {
    for (const o of this.#store.all("order", ...AT_VENUE)) this.#move(o, "RESTARTED");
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
