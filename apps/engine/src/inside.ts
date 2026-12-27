// Runs inside a package's process, with the package and nothing else of the platform. The engine sends
// an action and the state; what the reducer made of them, and all it did on the way, is handed over
// with the answer, so the engine stores all of it or none.
import { ask, figures, serve, type Json } from "./wire.ts";

const object = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const words = (query: Json = {}): Json =>
  Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]));

/** What `ctx` holds follows from what the owner approved. The engine checks every use of it again. */
function contextOf(given: Json, did: unknown[][]): Json {
  // As it is now: what the strategy changes afterwards is not what it said.
  const does = (what: string, ...args: unknown[]): void =>
    void did.push(JSON.parse(JSON.stringify([what, ...args], figures)));
  const access = given.access as string[];
  const reads = {
    get: (path: string, query?: Json): unknown => ask("okx", String(path), words(query)),
  };
  const trades = {
    opens: given.opens,
    propose(kind: string, order: Json, why: string, minutes = 30): string {
      const id = String(ask("propose", kind, order, String(why), Number(minutes)));
      did.push(["propose", id]);
      return id;
    },
    withdraw: (id: string): void => does("withdraw", String(id)),
    pauseOpens(reason: string): void {
      trades.opens = false;
      does("pause", String(reason));
    },
  };
  const web = (given.web as string[]).map((name) => [
    name,
    { get: (query?: Json): unknown => ask("web", name, words(query)) },
  ]);
  return {
    now: new Date(given.now),
    ...(access.length && { okx: access.includes("trade") ? Object.assign(trades, reads) : reads }),
    ...(web.length && { web: Object.fromEntries(web) }),
    notify: (what: unknown, more: unknown = ""): void => does("notify", String(what), String(more)),
    history: (field: string, since: Date): { at: Date; value: number }[] =>
      (ask("history", String(field), since.toISOString()) as [string, number][]).map(
        ([at, value]) => ({ at: new Date(at), value }),
      ),
    log: (text: unknown): void => does("log", String(text)),
  };
}

await serve((code) => {
  const { reducer, initial, migrate } = code;
  if (typeof reducer !== "function") throw new Error("strategy.ts exports no function reducer");
  if (!object(initial)) throw new Error("strategy.ts exports no object initial");
  if (migrate !== undefined && typeof migrate !== "function")
    throw new Error("migrate is no function");
  const first = JSON.stringify(initial, figures);
  return async ({ call, args, context }) => {
    if (call === "begin") {
      const [old] = args as [Json | null];
      const made = old === null ? {} : migrate === undefined ? old : await migrate(old);
      if (!object(made)) throw new Error("migrate gave back no object");
      return { did: [], memory: { ...JSON.parse(first), ...made } };
    }
    const did: unknown[][] = [];
    const { state } = context;
    await reducer(state, args[0], contextOf(context, did));
    return { did, memory: state };
  };
});
