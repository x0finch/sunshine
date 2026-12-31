// The engine's line to the frontend: kept open so that the frontend can say at once that there is
// something to fetch. Nothing depends on it: while it is down the engine asks as often as it did
// before there was one.
import { heard, LINE } from "@sunshine/shared/link";
import { step } from "@sunshine/shared/machine";
import type { Config } from "./config.ts";
import type { Pass } from "./pass.ts";
import { logger, sleep } from "./util.ts";

const log = logger("engine.line");
/** Seconds it waits for a line it asked for. */
const DIAL = 15;
/** The longest it waits before it asks for a line again, in seconds. */
const LONGEST_WAIT = 30;

/** What the engine does with what it hears. `asked`: somebody looks at this strategy now. */
export interface Heard {
  nudged: () => void;
  asked: (strategy: string) => void;
  /** Somebody reads a list these are on. */
  glanced: (strategies: string[]) => void;
}
/** Opens a line there, saying who asks. */
export type Dial = (url: string, session: string) => WebSocket;
const dial: Dial = (url, session) =>
  // Bun's own: a browser's WebSocket takes no headers, and a session has no place in an address.
  new WebSocket(url, { headers: { authorization: `Bearer ${session}` } } as never);

export class Line {
  state = "down";
  readonly #config: Config;
  readonly #pass: Pass;
  readonly #nudged: () => void;
  readonly #asked: (strategy: string) => void;
  readonly #glanced: (strategies: string[]) => void;
  readonly #signal: AbortSignal;
  readonly #dial: Dial;

  /** `heard.nudged` is called when the frontend says there is something, and when a line was just opened or
   * has ended: what was said while there was none is not said again, and without one the engine has
   * to ask by itself from now on, not from when it next would have. */
  constructor(config: Config, pass: Pass, heard: Heard, signal: AbortSignal, open: Dial = dial) {
    this.#config = config;
    this.#pass = pass;
    this.#nudged = heard.nudged;
    this.#asked = heard.asked;
    this.#glanced = heard.glanced;
    this.#signal = signal;
    this.#dial = open;
  }

  get up(): boolean {
    return this.state === "up";
  }

  #move(event: string): string[] {
    const next = step("line", this.state, event);
    if (next === null) return [];
    if (next.state !== this.state) log.info(`${this.state} -> ${next.state} (${event})`);
    this.state = next.state;
    return next.effects;
  }

  /** Keeps a line open until the engine ends: asks again when one ends, ever more seldom while none
   * is taken. */
  async run(): Promise<void> {
    let wait = 1;
    while (!this.#signal.aborted) {
      const wasUp = await this.#once();
      wait = wasUp ? 1 : Math.min(LONGEST_WAIT, wait * 2);
      // Not all at the same moment, should there ever be more than one.
      await sleep(wait * (0.5 + Math.random() / 2), this.#signal);
    }
  }

  /** One line from asking for it to its end. Whether it was ever up. */
  async #once(): Promise<boolean> {
    // Asked for with the engine's session; without one there is no line to ask for yet.
    let session: string;
    try {
      session = await this.#pass.held();
    } catch {
      // Why there is none the engine's calls say, which ask for it as well.
      return false;
    }
    return this.#with(session);
  }

  #with(session: string): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const { ping, pong } = this.#config.pace;
    let wasUp = false;
    let asked: ReturnType<typeof setInterval> | undefined;
    let answer: ReturnType<typeof setTimeout> | undefined;
    this.#move("DIALED");
    let ws: WebSocket;
    try {
      ws = this.#dial(this.#config.line, session);
    } catch (e) {
      log.warn(`no line can be asked for: ${String(e)}`);
      this.#move("CLOSED");
      return Promise.resolve(false);
    }
    const hangUp = (): void => {
      try {
        ws.close();
      } catch {
        // Closed already.
      }
    };
    const taken = setTimeout(hangUp, DIAL * 1000);
    const ended = (event: string): void => {
      clearTimeout(taken);
      clearInterval(asked);
      clearTimeout(answer);
      this.#signal.removeEventListener("abort", hangUp);
      if (this.#move(event).includes("hangUp")) hangUp();
      if (wasUp) this.#nudged();
      resolve(wasUp);
    };
    this.#signal.addEventListener("abort", hangUp, { once: true });
    ws.addEventListener("open", () => {
      clearTimeout(taken);
      wasUp = true;
      if (this.#move("OPENED").includes("catchUp")) this.#nudged();
      asked = setInterval(() => {
        try {
          ws.send(LINE.ping);
        } catch {
          // Closing: its end is on its way.
        }
        answer ??= setTimeout(() => ended("SILENT"), pong * 1000);
      }, ping * 1000);
    });
    ws.addEventListener("message", ({ data }) => {
      const said = heard(data);
      if (said?.word === "nudge") this.#nudged();
      else if (said?.word === "show") this.#asked(said.strategy);
      else if (said?.word === "glance") this.#glanced(said.strategies);
      else if (said?.word === "pong") {
        clearTimeout(answer);
        answer = undefined;
      }
    });
    ws.addEventListener("close", () => ended("CLOSED"));
    return promise;
  }
}
