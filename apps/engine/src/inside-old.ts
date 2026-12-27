// Runs inside the process of a package of the older form: a class whose methods are called. What a
// strategy does during one call is handed over with the call's answer, so the engine stores all of it
// or none.
import { ask, figures, serve, type Json } from "./wire.ts";

class Context {
  readonly params: Json;
  memory: Json;
  state: string;
  readonly now: Date;
  readonly opens: boolean;
  /** This strategy's orders that have not ended, by id. */
  readonly orders: Json;
  readonly #transitions: { from: string[]; on: string; to: string }[];
  readonly #did: unknown[][] = [];

  constructor(given: Json) {
    this.params = given.params;
    this.memory = given.memory;
    this.state = given.state;
    this.now = new Date(given.now);
    this.opens = given.opens;
    this.orders = given.orders;
    this.#transitions = given.transitions;
  }

  static did(ctx: Context): unknown[][] {
    return ctx.#did;
  }
  #do(what: string, ...args: unknown[]): void {
    // As it is now: what the strategy changes afterwards is not what it said.
    this.#did.push(JSON.parse(JSON.stringify([what, ...args], figures)));
  }

  read(path: string, query: Json = {}): any {
    const q = Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]));
    return ask("read", path, q);
  }
  move(event: string): boolean {
    const t = this.#transitions.find((x) => x.on === event && x.from.includes(this.state));
    if (t === undefined) return false;
    this.state = t.to;
    this.#do("move", event);
    return true;
  }
  report(values: Json): void {
    this.#do("report", values);
  }
  metric(name: string, value: unknown): void {
    this.#do("metric", name, Number(value));
  }
  notify(what: unknown, more: unknown = ""): void {
    this.#do("notify", String(what), String(more));
  }
  log(text: unknown): void {
    this.#do("log", String(text));
  }
  propose(kind: string, order: Json, why: string, minutes = 30): string {
    const id = String(ask("propose", kind, order, String(why), Number(minutes)));
    this.#did.push(["propose", id]);
    this.orders[id] = { state: "waiting", kind, order };
    return id;
  }
  withdraw(id: string): void {
    this.#do("withdraw", String(id));
  }
}

await serve((code) => {
  const target = new code.Strategy() as Json;
  return async (call) => {
    const ctx = new Context(call.context);
    if (typeof target[call.call] === "function") await target[call.call](ctx, ...call.args);
    return { did: Context.did(ctx), memory: ctx.memory };
  };
});
