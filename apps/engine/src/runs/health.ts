// What the owner is told of a strategy that does not do its work: its code fails, or its process
// falls. How often that is said its own machines keep.
import { iso } from "../util.ts";
import type { Held } from "./held.ts";

const HOUR = 3600_000;
/** After this many falls in a row the owner hears of it once more. */
const KEEPS_FALLING = 3;

export class Health {
  readonly #held: Held;
  constructor(held: Held) {
    this.#held = held;
  }

  /** Shown at once and told at most once an hour: one that fails and works by turns would never be
   * quiet. */
  faulty(id: string): void {
    const { store, tasks, keys } = this.#held;
    const effects = store.move(store.the("strategyHealth", id), "FAILED") ?? [];
    // Often it is the exchange that takes the key no more, which is said as what it is.
    if (effects.length && !tasks.has("recheck")) void tasks.run("recheck", () => keys.recheck());
    // Said at most once an hour, which `faultNotice` keeps.
    if (effects.includes("notify"))
      store.move(this.#held.beside("faultNotice", id), "FAILED", {}, { toldAt: iso(store.now()) });
  }

  /** Lets the next failure be said of those the owner heard of an hour ago. */
  quieten(): void {
    const { store } = this.#held;
    const before = store.now().getTime() - HOUR;
    for (const notice of store.all("faultNotice", "told"))
      if (Date.parse(notice.data.toldAt ?? "") <= before) store.move(notice, "HOUR_PASSED");
  }

  /** Its process ended by itself. How long to wait before it is started again, in seconds. */
  fell(id: string): number {
    const { store } = this.#held;
    const run = this.#held.the(id);
    run.data.failures += 1;
    store.save(run);
    // The first fall is said, and the one after it had been started again this often.
    const guards = { againAndAgain: run.data.failures > KEEPS_FALLING };
    store.move(this.#held.beside("strategyFalls", id), "FELL", guards);
    return Math.min(300, 2 ** run.data.failures);
  }

  well(id: string): void {
    const { store } = this.#held;
    const run = this.#held.the(id);
    if (!run.data.failures) return;
    run.data.failures = 0;
    store.save(run);
    store.move(this.#held.beside("strategyFalls", id), "STEADY");
  }
}
