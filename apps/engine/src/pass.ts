// The engine's session with the frontend. It shows its credential once and is given a session, with
// which its calls and its line come; when the frontend takes that no more, it shows the credential
// again. So the credential goes over the wire seldom, and the frontend looks it up seldom.
import { engineCredential } from "@sunshine/shared/credential";
import { step } from "@sunshine/shared/machine";
import type { Config } from "./config.ts";
import type { Http } from "./door.ts";
import { logger } from "./util.ts";

const log = logger("engine.pass");
/** Where the engine is given a session for its credential. */
export const SESSION_PATH = "/engine/session";

/** The frontend answered, and gave none. */
export class NoSession extends Error {}

export class Pass {
  state = "none";
  #session = "";
  #asking: Promise<string> | null = null;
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
    // Asking in vain is the caller's to say, as often as it calls; here only what changes for good.
    if (next.state === "held" || this.state === "held")
      log.info(`${this.state} -> ${next.state} (${event})`);
    this.state = next.state;
    return true;
  }

  /** The session to call with, asked for where there is none. Fails as the asking failed when the
   * frontend gave none: the caller's call did not take place, and its next asks again. */
  held(): Promise<string> {
    if (this.state === "held") return Promise.resolve(this.#session);
    if (this.#move("ASKED")) this.#asking = this.#ask();
    return this.#asking ?? Promise.reject(new NoSession("no session was asked for"));
  }

  /** The frontend turned away a call that came with this session. One asked for since stands. */
  refused(session: string): void {
    if (session === this.#session) this.#move("REFUSED");
  }

  async #ask(): Promise<string> {
    try {
      // Never ENGINE_TOKEN itself: the engine's key is worked out from it.
      const credential = engineCredential(this.#config.token);
      const r = await this.#http(this.#config.url + SESSION_PATH, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}` },
        redirect: "manual",
        signal: AbortSignal.any([this.#signal, AbortSignal.timeout(20_000)]),
      });
      // A frontend from before sessions has none to give and takes the credential itself: so that
      // one put back hears the engine, the emergency stop included. Asked again with the next call,
      // for the frontend that gives sessions looks a credential up at a cost.
      if (r.status === 404) {
        this.#move("NOT_GIVEN");
        return credential;
      }
      if (r.status !== 200) throw new NoSession(`the frontend gave no session: ${r.status}`);
      const { token } = (await r.json()) as { token?: unknown };
      if (typeof token !== "string" || token === "")
        throw new NoSession("the frontend's answer holds no session");
      this.#session = token;
      this.#move("GIVEN");
      return token;
    } catch (e) {
      this.#move("NOT_GIVEN");
      throw e;
    }
  }
}
