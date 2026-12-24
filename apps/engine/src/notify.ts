// Messages to the owner. The console sends them to his Telegram; the engine only hands them over,
// once each, with everything else it tells the console.
import type { Notice } from "@sunshine/shared/records";
import type { Config } from "./config.ts";
import type { Store } from "./store.ts";
import { iso } from "./util.ts";

/** What Telegram would make a link of: with a scheme, or a bare name with an ending. */
const ADDRESS =
  /[a-z][a-z0-9+.-]*:\/\/\S+|(?<![\p{L}\p{N}_.])(?:[\p{L}\p{N}_-]+\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?/giu;

export class Notices {
  readonly #store: Store;
  readonly #config: Config;
  constructor(store: Store, config: Config) {
    this.#store = store;
    this.#config = config;
  }

  /** Hands over a message, with the page of the console that shows what it is about.
   * One that `asks` for a decision waits among the approvals, so the console does not list it as
   * news; Telegram gets it like any other.
   * Those `about` the same thing that still wait to be sent become one. */
  say(
    topic: Notice["topic"],
    given: string,
    {
      about = null,
      page = "",
      asks = false,
    }: { about?: string | null; page?: string; asks?: boolean } = {},
  ): void {
    // A strategy or an agent wrote part of it, and a link of theirs could pass for the one where
    // to sign.
    const plain = given.replace(ADDRESS, "（网址已去掉）");
    const text = page ? `${plain} ${this.#config.origin}${page}` : plain;
    const store = this.#store;
    store.tx(() => {
      const id = `n${store.next("notice")}`;
      store.report("notice", { id, topic, asks, text, about, at: iso(store.now()) });
    });
  }
}
