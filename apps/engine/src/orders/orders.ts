// Orders: from a strategy's proposal to the last word on it. What is in one and what follows next is for
// the function it was given to say, which hears of it by messages: the owner signed, or it is time to
// look. Nothing here knows an exchange, nor who hears what became of an order (listeners.ts).
//
// What holds here whatever happens: nothing is sent that the owner did not sign exactly; a signed
// request is sent once; no answer is never taken for a no. How much to risk is between the strategy and
// the owner: the platform works out no figure for it.
import type { Ended, OrderWanted } from "@sunshine/capabilities/tools";
import { hashOf, hex, type Bytes } from "@sunshine/shared/bytes";
import { label } from "@sunshine/shared/machine";
import type { ShownOrder } from "@sunshine/shared/records";
import {
  OwnerRequest,
  type Assertion,
  type Keys as Chosen,
  type Sealed,
} from "@sunshine/shared/requests";
import type { Config } from "../config.ts";
import { NO_KEY, type Keys } from "../keys/keys.ts";
import type { Seal } from "../keys/seal.ts";
import { signedByOwner } from "../owner/owner.ts";
import type { Store } from "../store/store.ts";
import type { EndedOrder, OrderData, Thing } from "../store/things.ts";
import {
  Bell,
  cut,
  iso,
  logger,
  messageOf,
  nameOf,
  plus,
  Refused,
  sleep,
  Tasks,
  unless,
} from "../util.ts";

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
/** Longest between two looks at one order, in seconds. */
const LONGEST_LOOK = 30;
type Stored = Thing<"order">;
type SignOrder = Extract<OwnerRequest, { kind: "signOrder" }>;

/** What a capability asked for, with whose it is and which of the strategy's keys the owner is to sign it
 * with, by the capability's own name for it. Nothing here looks into it. */
export interface Wanted extends Omit<OrderWanted, "content"> {
  secret: string;
  content: OrderWanted["content"] & Pick<ShownOrder, "capability">;
}
/** What an order hears on its way. */
type OrderMessage =
  /** The owner signed: `signed` is what came from their phone, and nobody looked at it yet. */
  | { type: "signed"; signed: unknown; at: string }
  /** It was sent, or may have been: time to ask what became of it. */
  | { type: "look" };
/** An order as its function has it while it takes in one message. It says what is so; whether that
 * moves the order, its state decides. */
interface OrderStep {
  readonly id: string;
  readonly kind: "open" | "close";
  readonly request: ShownOrder["request"];
  /** Stores that it is about to be sent, then runs `send`, once for each signature. Raises Refused,
   * and sends nothing, when it was signed with another key or may not go now. */
  send(key: string, send: () => Promise<unknown>): Promise<unknown>;
  /** It is not there. The owner is asked to sign again as soon as the last signature can no longer be
   * accepted, and not before. */
  again(note?: string): void;
  /** `fill`: what the owner reads of a fill. */
  end(ended: Ended, fill?: string): void;
}
/** `keys`: those the strategy had when it proposed the order. When it was sent and this says nothing
 * more, the exchange took it; when this raises after that, nobody knows whether it did. */
type OnMessage = (message: OrderMessage, order: OrderStep, keys: Chosen) => Promise<void>;
/** What a capability has of the orders while a strategy calls it. */
export interface OrderTools {
  create(wanted: Wanted): Promise<string>;
  /** In memory alone: after a restart it is given again. */
  on(id: string, onMessage: OnMessage): void;
}

/** The same, and how what came of the call is stored. */
interface OrderCall extends OrderTools {
  made(): string | null;
  store(): void;
  /** Only once it is stored. Those that had ended before. */
  follow(): EndedOrder[];
}
const ONE_AT_A_TIME = "上一张单还没有结束，一次只能有一张";

/** How it ended, for its strategy. One that never got to the exchange says why: its state says the
 * owner rejected it, and of the others whether their time ran out. */
export const endOf = ({ id, state, data: { kind, ended, expired } }: Stored): EndedOrder => {
  if (ended) return { id, kind, ...ended };
  const taken = expired ? "expired" : "withdrawn";
  return { id, kind, result: "void", why: state === "rejected" ? "rejected" : taken };
};
/** What the owner reads of one that ended without a fill. */
const noteOf = (ended: Ended): string =>
  ended.result === "rejected" ? cut(ended.reason, 200) : "这个价格没有人成交";

export class Orders {
  readonly #store: Store;
  readonly #config: Config;
  readonly #seal: Seal;
  readonly #keys: Keys;
  readonly #functions = new Map<string, OnMessage>();
  /** Rings when an order is followed. */
  readonly #followed = new Bell();
  readonly #tasks = new Tasks("engine.orders");

  constructor(store: Store, config: Config, seal: Seal, keys: Keys) {
    this.#store = store;
    this.#config = config;
    this.#seal = seal;
    this.#keys = keys;
  }

  /** Whether an order that has not ended is signed or looked up with this key. */
  needsKey(id: string): boolean {
    return this.#store
      .all("order", ...OPEN)
      .some((o) => [o.data.shown.key, ...Object.values(o.data.keys)].includes(id));
  }

  // A strategy proposes.

  live(strategy: string): Stored[] {
    return this.#store.all("order", ...OPEN).filter((o) => o.data.strategy === strategy);
  }
  #paused(strategy: string): boolean {
    return this.#store.get("opensSwitch", strategy)?.state === "paused";
  }

  /** The orders as one call of a strategy has them: nothing of it counts before that call is stored. */
  call(strategy: string): OrderCall {
    let made: OrderData | null = null;
    const followed = new Map<string, OnMessage>();
    return {
      create: async (wanted) => {
        if (made !== null) throw new Refused(ONE_AT_A_TIME);
        made = await this.#prepare(strategy, wanted);
        return made.id;
      },
      on: (id, onMessage) => {
        const data = made?.id === id ? made : this.#store.get("order", id)?.data;
        if (data?.strategy !== strategy) throw new Refused(`这个策略没有订单 ${id}`);
        followed.set(id, onMessage);
      },
      made: () => made?.id ?? null,
      store: () => {
        if (made === null) return;
        this.#store.create("order", made.id, made);
        this.#store.create("orderReminder", made.id, {});
      },
      follow: () =>
        [...followed].flatMap(([id, onMessage]) => {
          const ended = this.#on(id, onMessage);
          return ended === null ? [] : [ended];
        }),
    };
  }

  async #prepare(strategy: string, wanted: Wanted): Promise<OrderData> {
    const store = this.#store;
    const run = store.the("strategyRun", strategy);
    const { manifest, keys: chosen, version } = run.data;
    const { kind, order, content, title, lines, secret, signatureSeconds } = wanted;
    const why = wanted.why.trim();
    if (run.state === "finishing") throw new Refused("策略正在下线，不能再提单");
    if (kind === "open" && this.#paused(strategy)) throw new Refused("已暂停开仓");
    if (this.live(strategy).length) throw new Refused(ONE_AT_A_TIME);
    if (!why || wanted.why.length > 400) throw new Refused("要写明理由，1 到 400 个字");
    if (this.#keys.problem(manifest, chosen)) throw new Refused(NO_KEY);
    const now = store.now();
    const keep = Math.min(Math.max(wanted.minutes || 0, 2), LONGEST_MINUTES);
    const id = String(store.next("order"));
    const key = chosen[secret];
    if (key === undefined) throw new Refused(NO_KEY);
    const shown: ShownOrder = {
      ...content,
      id,
      key,
      account: this.#keys.accountName(key),
      strategy: manifest.name,
      expiresAt: iso(plus(now, keep * 60)),
    };
    const hash = await hashOf(shown);
    return {
      ...{ id, strategy, version, kind, order, why, shown, title, lines },
      keys: chosen,
      signatureSeconds: signatureSeconds,
      hash: hex(hash),
      createdAt: iso(now),
      ...{ note: "", fill: "", ended: null, expired: false, windowEnds: null, since: null },
    };
  }

  /** Goes on with an order from the state it is in; how it ended when it has. */
  #on(id: string, onMessage: OnMessage): EndedOrder | null {
    const o = this.#store.the("order", id);
    if (!OPEN.includes(o.state)) return endOf(o);
    const first = !this.#functions.has(id);
    this.#functions.set(id, onMessage);
    this.#followed.ring();
    // Whatever sent it is gone with the engine before: it is looked up and never sent again.
    if (first && AT_EXCHANGE.includes(o.state)) this.#move(o, "RESTARTED");
    return null;
  }

  report(o: Stored): void {
    const { strategy, version, kind, why, shown, hash, createdAt, note, fill, windowEnds } = o.data;
    const said = { strategy, version, kind, why, shown, hash, createdAt, note, fill, windowEnds };
    this.#store.report("order", { id: o.id, state: o.state, ...said });
  }

  /** Moves an order and runs what the move asks for that is the order's own. Who else hears of it is
   * no matter of its own. */
  #move(
    o: Stored,
    event: string,
    guards: Record<string, boolean> = {},
    changes: Partial<OrderData> = {},
  ): string[] {
    const before = this.#store.the("order", o.id).state;
    const effects = this.#store.move(o, event, guards, changes) ?? [];
    if (before !== o.state) log.info(`order ${o.id}: ${before} -> ${o.state}`);
    if (!OPEN.includes(o.state)) this.#functions.delete(o.id);
    if (effects.includes("queryExchange")) this.#watch(o.id);
    return effects;
  }

  // The owner signs.

  /** Records and sends what the phone signed. Returns why not, or an empty text. `before`: it was
   * handed to an engine before this one, which may have sent it: it is looked up, never sent. */
  async sign(request: SignOrder, sealed: Sealed | null, before = false): Promise<string> {
    const store = this.#store;
    const o = store.get("order", request.target);
    if (o === null) return "引擎没有这张订单";
    // Taken before a restart cut the answer off.
    if (o.data.signedBy === request.id) return "";
    if (!UNSIGNED.includes(o.state)) return `这张单现在是“${label("order", o.state)}”，不能签名`;
    if (request.hash !== o.data.hash) return "签名的内容和引擎的建议单不一样，没有发送";
    if (before) return this.#perhapsSent(o, request);
    const onMessage = await this.#follower(o.id);
    if (!onMessage) return "策略还没有接上这张单，没有发送，请过一会儿再签";
    let signed: unknown;
    try {
      const bound = Uint8Array.fromHex(o.data.hash) as Bytes;
      signed = await this.#seal.open(sealed!, bound);
    } catch {
      return "签名的内容打不开，没有发送";
    }
    // Answered as soon as it is stored: what the exchange says may take longer.
    const { promise, resolve } = Promise.withResolvers<string>();
    const deliver = () => this.#signed(o, onMessage, request, signed, () => resolve(""));
    void this.#tasks.run(`signed ${o.id}`, async () => resolve(await deliver()));
    return unless(this.#tasks.signal, promise);
  }

  /** A signature an engine before this one was handed and did not answer, found when this one starts,
   * however late: it is taken as sent and looked up. Not for one that is not the owner's. */
  async handedBefore(given: unknown, assertion: unknown): Promise<void> {
    const read = OwnerRequest.safeParse(given);
    if (!read.success || read.data.kind !== "signOrder") return;
    const request = read.data;
    const asked = given as Parameters<typeof signedByOwner>[0];
    const owners = await signedByOwner(asked, assertion as Assertion | null, this.#config);
    if (!owners) return;
    const o = this.#store.get("order", request.target);
    if (o === null || o.data.signedBy === request.id || !UNSIGNED.includes(o.state)) return;
    if (request.hash !== o.data.hash) return;
    this.#perhapsSent(o, request);
  }

  /** An engine before this one was handed the signature and is gone: whether it sent it nobody knows.
   * It is taken as sent and looked up, as one is that was being sent when the engine stopped. Not
   * found once its signature can no longer be accepted, the owner is asked to sign again. */
  #perhapsSent(o: Stored, request: SignOrder): string {
    const signedAt = new Date(request.signedAt);
    const changes = {
      note: "",
      signedBy: request.id,
      since: iso(this.#store.now()),
      windowEnds: iso(plus(signedAt, o.data.signatureSeconds)),
    };
    const effects = this.#move(o, "SIGNED", { acceptable: true }, changes);
    if (!effects.includes("sendRequest")) return "这张单已经不能签名";
    // Looked up once its strategy follows it again; one that already does looks now.
    if (this.#functions.has(o.id)) this.#move(o, "RESTARTED");
    return "";
  }

  /** Has an order take in that it was signed. Why nothing was sent, or an empty text. */
  async #signed(
    o: Stored,
    onMessage: OnMessage,
    request: SignOrder,
    signed: unknown,
    stored: () => void,
  ): Promise<string> {
    const at = request.signedAt;
    // How far this one signature got: not sent, sent, and what came of it said by its capability.
    let step: "unsent" | "sent" | "said" = "unsent";
    const says = (work: () => void) => (): void => {
      // Before it was sent there is nothing to say of it.
      if (step === "unsent") throw new Error("nothing was sent yet");
      step = "said";
      work();
    };
    const send: OrderStep["send"] = async (key, go) => {
      if (step !== "unsent") throw new Error("a signature is sent once");
      this.#record(o, key, request);
      step = "sent";
      stored();
      try {
        return await go();
      } finally {
        this.#move(o, "SEND_DONE");
      }
    };
    const refused = (expired: boolean, changes: Partial<OrderData>): void =>
      void this.#move(o, "REFUSED", { signatureExpired: expired }, changes);
    const handle: OrderStep = {
      ...this.#handle(o),
      send,
      again: (note = "") => says(() => refused(true, { note: cut(note, 200) }))(),
      end: (ended, fill = "") =>
        says(() => {
          if (ended.result === "filled") this.#move(o, "FILL_FOUND", {}, { ended, fill });
          else refused(false, { ended, note: noteOf(ended) });
        })(),
    };
    let taken = true;
    try {
      await onMessage({ type: "signed", signed, at }, handle, o.data.keys);
    } catch (e) {
      taken = false;
      if (step === "unsent") {
        if (e instanceof Refused) return e.message;
        log.error(`order ${o.id}`, e);
        return "现在核对不了这张单，没有发送";
      }
      // Whatever failed here, the request may have arrived.
      log.warn(`order ${o.id}: no answer to sending that can be read: ${messageOf(e)}`);
    }
    if (step === "unsent") return "这张单没有发送，请再签一次";
    if (step === "said") return "";
    if (!taken) this.#move(o, "NO_ANSWER");
    else {
      this.#keys.answered(o.data.shown.key);
      await this.#look(o);
      if (o.state === "sent") this.#watch(o.id);
    }
    return "";
  }

  #handle({ id, data }: Stored): Pick<OrderStep, "id" | "kind" | "request"> {
    return { id, kind: data.kind, request: data.shown.request };
  }

  /** Stores that a signed order is about to be sent. Raises Refused when it may not be: it is judged
   * as it is now, for checking it took a while, and nothing in here waits. */
  #record(o: Stored, key: string, request: SignOrder): void {
    if (!this.#keys.signs(o.data.shown.key, key))
      throw new Refused("签名用的不是这张单要的密钥，没有发送");
    const signedAt = new Date(request.signedAt);
    const why = this.#refusal(o, signedAt);
    if (why) {
      this.#move(o, "SIGNED", { acceptable: false }, { note: why });
      throw new Refused(why);
    }
    const window = {
      since: iso(this.#store.now()),
      windowEnds: iso(plus(signedAt, o.data.signatureSeconds)),
    };
    const changes = { note: "", signedBy: request.id, ...window };
    const effects = this.#move(o, "SIGNED", { acceptable: true }, changes);
    if (!effects.includes("sendRequest")) throw new Refused("这张单已经不能签名");
  }

  /** Just after a restart the strategy takes a moment to follow its order again. */
  async #follower(id: string): Promise<OnMessage | undefined> {
    const late = sleep(this.#config.pace.command, this.#tasks.signal).then(() => true);
    late.catch(() => {});
    for (;;) {
      const rung = this.#followed.next.then(() => false);
      const found = this.#functions.get(id);
      if (found) return found;
      const tooLate = await Promise.race([rung, late]);
      if (tooLate) return undefined;
    }
  }

  #refusal(o: Stored, signedAt: Date): string {
    const window = o.data.signatureSeconds;
    const now = this.#store.now().getTime();
    if (this.#store.get("emergencyStop", "engine")?.state !== "normal")
      return "紧急停止中，引擎不发送订单";
    if (!this.#config.trading) return "引擎没有打开交易（TRADING_ENABLED）";
    if (Date.parse(o.data.shown.expiresAt) - now < window * 1000)
      return `建议单的剩余时间不够 ${window} 秒`;
    if (Math.abs(now - signedAt.getTime()) > (window - MARGIN) * 1000)
      return "签名太旧了，请再签一次";
    if (o.data.kind === "open" && this.#paused(o.data.strategy)) return "这个策略暂停了开仓";
    return "";
  }

  // Looking an order up, never sending it again.

  /** Has it asked once what became of the order. */
  async #look(o: Stored): Promise<void> {
    const onMessage = this.#functions.get(o.id);
    if (!onMessage) return;
    // Read before asking: "not there" counts only when asked after the window had closed.
    const closed = this.#store.now().getTime() > this.#closes(o);
    let moved = false;
    const move = (...given: [event: string, Record<string, boolean>, Partial<OrderData>]): void => {
      moved = true;
      this.#move(o, ...given);
    };
    const handle: OrderStep = {
      ...this.#handle(o),
      send: () => Promise.reject(new Error("only what was just signed is sent")),
      again: () => {
        if (this.#store.the("order", o.id).state !== "checking") return;
        move("NOT_FOUND", { requestWindowClosed: closed }, {});
      },
      end: (ended, fill = "") =>
        ended.result === "filled"
          ? move("FILL_FOUND", {}, { ended, fill, note: "" })
          : move("CANCEL_FOUND", {}, { ended, note: noteOf(ended) }),
    };
    try {
      await onMessage({ type: "look" }, handle, o.data.keys);
    } catch (e) {
      log.warn(`order ${o.id}: looking it up failed: ${nameOf(e)}`);
    }
    if (moved) return;
    // It may have moved while the exchange was asked, as at an emergency stop.
    o.state = this.#store.the("order", o.id).state;
    if (o.state === "checking") this.#move(o, "QUERY_FAILED");
    else if (closed) this.#move(o, "NO_ANSWER");
  }

  /** When the last signature can surely no longer be accepted. */
  #closes(o: Stored): number {
    return Date.parse(o.data.windowEnds!) + MARGIN * 1000;
  }

  /** Looks until the order has ended, ever more seldom, but at once when its signature can no longer
   * be accepted; one watcher per order. */
  #watch(id: string): void {
    const name = `watch ${id}`;
    if (this.#tasks.has(name)) return;
    void this.#tasks.run(name, async () => {
      for (let wait = this.#config.pace.poll; ; wait = Math.min(LONGEST_LOOK, wait * 2)) {
        const signed = this.#store.the("order", id);
        const left = (this.#closes(signed) - this.#store.now().getTime()) / 1000;
        await sleep(left > 0 ? Math.min(wait, left + 0.1) : wait, this.#tasks.signal);
        const o = this.#store.the("order", id);
        if (o.state !== "sent" && o.state !== "checking") return;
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

  /** One not signed yet that is of a capability the engine does not have, as of a time with other
   * names, could never be sent: it is taken back, not left to be signed in vain. */
  restarted(known: (capability: string) => boolean): void {
    for (const o of this.#store.all("order", ...UNSIGNED))
      if (!known(o.data.shown.capability))
        this.#move(o, "WITHDRAWN", {}, { note: "引擎读不懂这张单存下的样子" });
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
    for (const reminder of this.#store.all("orderReminder", "quiet")) {
      const o = this.#store.get("order", reminder.id);
      if (o === null || !AT_EXCHANGE.includes(o.state)) continue;
      if (Date.parse(o.data.since ?? "") <= late) this.#store.move(reminder, "OVERDUE");
    }
  }

  expire(): void {
    const now = this.#store.now().getTime();
    for (const o of this.#store.all("order", ...UNSIGNED))
      if (Date.parse(o.data.shown.expiresAt) <= now)
        this.#move(o, "EXPIRED", {}, { expired: true });
  }

  stop(): Promise<void> {
    return this.#tasks.stop();
  }
}
