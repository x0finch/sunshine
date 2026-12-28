import { setTimeout as after } from "node:timers/promises";

import { Refused } from "@sunshine/exchanges/trading";

export { Refused };
/** The place a key is for does not take it any more. */
export class KeyRefused extends Refused {}
/** The package's code raised; `said` is the platform's own refusal when that is what it raised. */
export class Failed extends Error {
  readonly said: string | null;
  constructor(trace: string, said: string | null = null) {
    super(trace);
    this.said = said;
  }
}
/** The process ended, or was ended for not answering. */
export class Gone extends Error {}
/** Nothing usable came back; what became of the request is unknown. */
export class NoAnswer extends Error {}
/** What was waited for is no longer wanted. */
export class Stopped extends Error {}

/** A time as everything here writes it: UTC, with milliseconds. */
export const iso = (at: Date): string => at.toISOString();
export const plus = (at: Date, seconds: number): Date => new Date(at.getTime() + seconds * 1000);

/** What a package gave as words, however it wrote them. */
export const cut = (v: unknown, most: number): string =>
  (typeof v === "string" ? v : JSON.stringify(v ?? "")).slice(0, most);

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const nameOf = (e: unknown): string => (e instanceof Error ? e.constructor.name : typeof e);

type Level = "info" | "warn" | "error";
const write =
  (level: Level, name: string) =>
  (text: string, e?: unknown): void => {
    const trace = e === undefined ? "" : `\n${(e instanceof Error && e.stack) || messageOf(e)}`;
    console[level](`${new Date().toISOString()} ${level.toUpperCase()} ${name}: ${text}${trace}`);
  };
export const logger = (name: string) => ({
  info: write("info", name),
  warn: write("warn", name),
  error: write("error", name),
});

/** What `work` gives, unless the signal comes first. */
export function unless<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const stop = (): void => reject(new Stopped());
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });
  work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  return promise;
}

export async function sleep(seconds: number, signal?: AbortSignal): Promise<void> {
  try {
    await after(Math.max(0, seconds) * 1000, undefined, { signal });
  } catch {
    throw new Stopped();
  }
}

/** Rings for everyone who waits at that moment. */
export class Bell {
  #next = Promise.withResolvers<void>();
  get next(): Promise<void> {
    return this.#next.promise;
  }
  ring(): void {
    this.#next.resolve();
    this.#next = Promise.withResolvers<void>();
  }
}

/** Work that nobody waits for. It ends with its owner, and what it raises is logged. */
export class Tasks {
  readonly #stop = new AbortController();
  readonly #running = new Map<string, Promise<void>>();
  readonly #log;
  #n = 0;
  constructor(name: string) {
    this.#log = logger(name);
  }
  get signal(): AbortSignal {
    return this.#stop.signal;
  }
  has(name: string): boolean {
    return this.#running.has(name);
  }
  run(name: string, work: () => Promise<void>, signal = this.signal): Promise<void> {
    const key = this.#running.has(name) ? `${name} ${++this.#n}` : name;
    const task = unless(signal, work())
      .catch((e: unknown) => {
        if (!(e instanceof Stopped) && !this.signal.aborted) this.#log.error(name, e);
      })
      .finally(() => this.#running.delete(key));
    this.#running.set(key, task);
    return task;
  }
  async stop(): Promise<void> {
    this.#stop.abort();
    await Promise.all(this.#running.values());
  }
}
