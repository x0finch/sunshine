// When the frontend is told how a strategy stands. A strategy is called every minute and D1 counts every
// row, so what only moved waits, and what is no other is not said again. This knows nothing of what a
// strategy is: it is given what would be said, in words and in figures, and says whether it is time.
import { LOOKS } from "@sunshine/shared/link";

/** Why it is asked. `now`: something happened, say it whatever it is. `moved`: a call that only the
 * clock asked for. `asked`: somebody looks at the strategy. `glanced`: somebody reads a list it is on. */
export type Told = "now" | "moved" | "asked" | "glanced";
/** How a strategy stands: what it says in words, which is told at once, and its figures. */
export interface Standing {
  words: string;
  figures: string;
}
/** What goes with the next thing said of a strategy: the points of the figures whose course is kept,
 * and the version whose result is another. */
export interface Waiting {
  figures: Map<string, { at: string; value: number }>;
  version: string | null;
}

export class Telling {
  /** How long figures that only moved may wait, in milliseconds. */
  readonly #patience: number;
  readonly #said = new Map<string, Standing & { at: number }>();
  readonly #waiting = new Map<string, Waiting>();

  constructor(patience: number) {
    this.#patience = patience;
  }

  /** Whether it is time to say this:
   * - `now`, always, and whenever the words are others or nothing was said yet;
   * - `moved`, other figures once the last were said long enough ago;
   * - `asked`, other figures, and else once in a while, by which the page sees that it is called;
   * - `glanced`, other figures. */
  due(id: string, standing: Standing, told: Told, at: number): boolean {
    const last = this.#said.get(id);
    if (told === "now" || last === undefined || last.words !== standing.words) return true;
    const others = last.figures !== standing.figures;
    const since = at - last.at;
    if (told === "asked") return others || since >= LOOKS.sayAnywayMs;
    if (told === "glanced") return others;
    return others && since >= this.#patience;
  }

  /** It was said. What waited to go with it, which the caller sends too. */
  said(id: string, standing: Standing, at: number): Waiting {
    this.#said.set(id, { ...standing, at });
    const waited = this.#waits(id);
    this.#waiting.delete(id);
    return waited;
  }

  /** A figure whose course is kept: its latest point goes with what is next said. */
  figure(id: string, name: string, at: string, value: number): void {
    this.#waits(id).figures.set(name, { at, value });
  }
  /** What its version came to is another figure now. */
  result(id: string, version: string): void {
    this.#waits(id).version = version;
  }
  #waits(id: string): Waiting {
    const waiting = this.#waiting.get(id) ?? { figures: new Map(), version: null };
    this.#waiting.set(id, waiting);
    return waiting;
  }
}
