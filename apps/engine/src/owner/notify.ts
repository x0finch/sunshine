// Messages to the owner. The console sends them to his Telegram; the engine only hands them over,
// once each, with everything else it tells the console.
import type { Message, Notice } from "@sunshine/shared/records";
import type { Store } from "../store/store.ts";
import { iso } from "../util.ts";

/** What Telegram would make a link of: with a scheme, or a bare name with an ending. */
const ADDRESS =
  /[a-z][a-z0-9+.-]*:\/\/\S+|(?<![\p{L}\p{N}_.])(?:[\p{L}\p{N}_-]+\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?/giu;
/** A strategy or an agent wrote part of it, and a link of theirs could pass for the one where to
 * sign. */
const plain = (text: string): string => text.replace(ADDRESS, "（网址已去掉）");

export class Notices {
  readonly #store: Store;
  constructor(store: Store) {
    this.#store = store;
  }

  /** Hands over a message. One that asks for a decision waits among the approvals, so the console
   * does not list it as news; Telegram gets it like any other.
   * Those `about` the same thing that still wait to be sent become one. */
  say(topic: Notice["topic"], given: Message, about: string | null = null): void {
    const { tone, quote } = given;
    const message: Message = {
      ...given,
      what: plain(given.what),
      of: plain(given.of),
      lines: given.lines.filter(Boolean).map(plain),
      quote: quote && { from: plain(quote.from), text: plain(quote.text) },
    };
    const asks = tone === "sign" || tone === "review";
    const store = this.#store;
    store.tx(() => {
      const id = `n${store.next("notice")}`;
      store.report("notice", { id, topic, asks, message, about, at: iso(store.now()) });
    });
  }
}
