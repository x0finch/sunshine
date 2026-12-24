// Runs inside a package's process, with the package and nothing else of the platform.
//
// Lines of JSON on descriptors 3 and 4. What a strategy does during one call is handed over with the
// call's answer, so the engine stores all of it or none. A strategy asks and waits without a
// promise: one it forgot to await could propose an order nobody hears of.
import { readSync, writeSync } from "node:fs";
import Decimal from "decimal.js";

type Json = Record<string, any>;
Decimal.set({ precision: 40, toExpNeg: -40, toExpPos: 40 });

const chunk = Buffer.alloc(1 << 16);
let rest = Buffer.alloc(0);
function hear(): Json | null {
  const parts = [rest];
  for (let found = rest.indexOf(10); ;) {
    if (found >= 0) {
      const all = Buffer.concat(parts);
      const end = all.length - parts.at(-1)!.length + found;
      rest = all.subarray(end + 1);
      return JSON.parse(all.toString("utf8", 0, end)) as Json;
    }
    const n = readSync(3, chunk);
    if (n === 0) return null;
    parts.push(Buffer.from(chunk.subarray(0, n)));
    found = parts.at(-1)!.indexOf(10);
  }
}
/** JSON would write a figure that is none as null. */
const figures = (_: string, v: unknown): unknown => {
  if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError(`${v} is not a figure`);
  return v;
};
function say(message: Json): void {
  const line = Buffer.from(`${JSON.stringify(message, figures)}\n`);
  for (let sent = 0; sent < line.length;) sent += writeSync(4, line, sent);
}

/** The platform did not do what was asked; the text says why. */
class Refused extends Error {}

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
  #ask(what: string, ...args: unknown[]): any {
    say({ ask: what, args });
    const answer = hear();
    if (answer === null) process.exit(0);
    if ("refused" in answer) throw new Refused(answer.refused);
    return answer.value;
  }
  #do(what: string, ...args: unknown[]): void {
    // As it is now: what the strategy changes afterwards is not what it said.
    this.#did.push(JSON.parse(JSON.stringify([what, ...args], figures)));
  }

  read(path: string, query: Json = {}): any {
    const q = Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]));
    return this.#ask("read", path, q);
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
  notify(text: unknown): void {
    this.#do("notify", String(text));
  }
  log(text: unknown): void {
    this.#do("log", String(text));
  }
  propose(kind: string, order: Json, why: string, minutes = 30): string {
    const id = String(this.#ask("propose", kind, order, String(why), Number(minutes)));
    this.#did.push(["propose", id]);
    this.orders[id] = { state: "waiting", kind, order };
    return id;
  }
  withdraw(id: string): void {
    this.#do("withdraw", String(id));
  }
}

const trace = (e: unknown): string =>
  (e instanceof Error ? (e.stack ?? String(e)) : String(e)).split("\n").slice(0, 10).join("\n");

const kind = process.argv[2]!;
let target: Json;
try {
  const loaded = (await import(`${process.cwd()}/${kind}.ts`)) as Json;
  target = kind === "strategy" ? (new loaded.Strategy() as Json) : loaded;
  say({ ready: true });
} catch (e) {
  say({ error: trace(e) });
  process.exit(1);
}
for (let call = hear(); call !== null; call = hear()) {
  try {
    if (kind === "strategy") {
      const ctx = new Context(call.context);
      if (typeof target[call.call] === "function") await target[call.call](ctx, ...call.args);
      say({ value: null, did: Context.did(ctx), memory: ctx.memory });
    } else say({ value: (await target[call.call](...call.args)) ?? null });
  } catch (e) {
    // A venue refuses an order by throwing a plain Error with the reason; any other kind of error
    // is a fault of its code.
    const plain = kind === "venue" && e instanceof Error && e.name === "Error";
    const refused = plain ? (e as Error).message : null;
    say({ error: trace(e), refused, said: e instanceof Refused ? e.message : null });
  }
}
process.exit(0);
