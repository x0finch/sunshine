// Runs inside a package's process, with the package and nothing else of the platform. The engine sends
// an action and the state; what the reducer made of them, and all it did on the way, is handed over
// with the answer, so the engine stores all of it or none.
import { ask, figures, note, serve, type Json } from "./wire.ts";

const object = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** What `ctx` holds follows from what the owner approved. The engine checks every use of it again. */
function contextOf(given: Json, did: unknown[][]): Json {
  // As it is now: what the strategy changes afterwards is not what it said.
  const does = (what: string, ...args: unknown[]): void =>
    void did.push(JSON.parse(JSON.stringify([what, ...args], figures)));
  const permitted: Json = {};
  for (const [capability, name] of given.tools as [string, string][]) {
    if (!Object.hasOwn(permitted, capability)) permitted[capability] = {};
    // The answer is there when `ask` comes back; a strategy awaits it all the same, as it would anything
    // that goes outside.
    // oxlint-disable-next-line typescript/require-await
    permitted[capability][name] = async (input: unknown): Promise<unknown> =>
      ask("use", [capability, name], input);
  }
  return {
    now: new Date(given.now),
    ...permitted,
    notify: (what: unknown, more: unknown = ""): void => {
      does("notify", String(what), String(more));
      note("notify", String(what));
    },
    // oxlint-disable-next-line typescript/require-await
    history: async (field: string, since: Date): Promise<{ at: Date; value: unknown }[]> =>
      (ask("history", String(field), since.toISOString()) as [string, unknown][]).map(
        ([at, value]) => ({ at: new Date(at), value }),
      ),
    log: (text: unknown): void => {
      does("log", String(text));
      note("log", String(text));
    },
    // What is asked for is checked, and stored with the rest of the call, by the engine.
    cron: (action: unknown, when: unknown): void => {
      if (when === null) return does("cron", String(action), null);
      if (when instanceof Date) return does("cron", String(action), { at: when.toISOString() });
      if (typeof when === "string") return does("cron", String(action), { cron: when });
      throw new TypeError("ctx.cron(action, when): when is a cron text, a Date or null");
    },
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
