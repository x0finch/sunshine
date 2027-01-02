// How a package's process talks to the engine: lines of JSON on descriptors 3 and 4. It asks and waits
// without a promise: a question somebody forgot to await could propose an order nobody hears of.
import { readSync, writeSync } from "node:fs";
import Decimal from "decimal.js";

export type Json = Record<string, any>;
Decimal.set({ precision: 40, toExpNeg: -40, toExpPos: 40 });

const chunk = Buffer.alloc(1 << 16);
let rest = Buffer.alloc(0);
export function hear(): Json | null {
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
export const figures = (_: string, v: unknown): unknown => {
  if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError(`${v} is not a figure`);
  return v;
};
export function say(message: Json): void {
  const line = Buffer.from(`${JSON.stringify(message, figures)}\n`);
  for (let sent = 0; sent < line.length;) sent += writeSync(4, line, sent);
}

/** The platform did not do what was asked; the text says why. */
export class Refused extends Error {}

/** Tells the engine of something as it happens, with no answer: a line of log or a message, for the
 * record of the call, which keeps it also when the call does not end well. */
export function note(...args: unknown[]): void {
  say({ note: args });
}

export function ask(what: string, ...args: unknown[]): any {
  say({ ask: what, args });
  const answer = hear();
  if (answer === null) process.exit(0);
  if ("refused" in answer) throw new Refused(answer.refused);
  return answer.value;
}

const trace = (e: unknown): string =>
  (e instanceof Error ? (e.stack ?? String(e)) : String(e)).split("\n").slice(0, 10).join("\n");

/** Loads the package, then answers one call after the other until the engine is gone. */
export async function serve(
  load: (
    code: Json,
  ) => (call: Json) => Promise<{ value?: unknown; did: unknown[][]; memory: unknown }>,
): Promise<never> {
  let answer: ReturnType<typeof load>;
  try {
    answer = load((await import(`${process.cwd()}/strategy.ts`)) as Json);
    say({ ready: true });
  } catch (e) {
    say({ error: trace(e) });
    process.exit(1);
  }
  for (let call = hear(); call !== null; call = hear()) {
    try {
      say({ value: null, ...(await answer(call)) });
    } catch (e) {
      say({ error: trace(e), said: e instanceof Refused ? e.message : null });
    }
  }
  process.exit(0);
}
