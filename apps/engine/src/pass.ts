// The engine's session with the frontend. It shows its credential once and is given a session, with
// which its calls and its line come; when the frontend takes that no more, it shows the credential
// again. So the credential goes over the wire seldom, and the frontend looks it up seldom.
import { step } from "@sunshine/shared/machine";
import type { Config } from "./config.ts";
import type { Http } from "./door.ts";
import { logger } from "./util.ts";

const log = logger("engine.pass");
/** Where the engine is given a session for its credential. */
export const SESSION_PATH = "/engine/session";

export class Pass {
  state = "none";
  #session = "";
  #asking: Promise<string | null> | null = null;
  readonly #config: Config;
  readonly #http: Http;
  readonly #signal: AbortSignal;

  constructor(config: Config, http: Http, signal: AbortSignal) {
    this.#config = config;
    this.#http = http;
    this.#signal = signal;
  }

  #move(event: string): boolean {
    const next = step("enginePass", this.state, event);
    if (next === null) return false;
    if (next.state !== this.state) log.info(`${this.state} -> ${next.state} (${event})`);
    this.state = next.state;
    return true;
  }

  /** The session to call with, asked for where there is none. Null when the frontend gave none: the
   * caller's call did not take place, and its next asks again. */
  held(): Promise<string | null> {
    if (this.state === "held") return Promise.resolve(this.#session);
    if (this.#move("ASKED")) this.#asking = this.#ask();
    return this.#asking ?? Promise.resolve(null);
  }

  /** The frontend turned away a call that came with this session. One asked for since stands. */
  refused(session: string): void {
    if (session === this.#session) this.#move("REFUSED");
  }

  async #ask(): Promise<string | null> {
    try {
      const r = await this.#http(this.#config.url + SESSION_PATH, {
        method: "POST",
        headers: { authorization: `Bearer ${this.#config.token}` },
        redirect: "manual",
        signal: AbortSignal.any([this.#signal, AbortSignal.timeout(20_000)]),
      });
      if (r.status !== 200) throw new Error(`the frontend answered ${r.status}`);
      const { token } = (await r.json()) as { token?: unknown };
      if (typeof token !== "string" || token === "") throw new Error("no session in the answer");
      this.#session = token;
      this.#move("GIVEN");
      return token;
    } catch (e) {
      if (!this.#signal.aborted)
        log.warn(`no session: ${e instanceof Error ? e.message : String(e)}`);
      this.#move("NOT_GIVEN");
      return null;
    }
  }
}
