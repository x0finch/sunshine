// What a strategy is to do: its list, kept until it has done each thing, across restarts too, and
// its timed actions. What came of a command is kept for who asked.
import { heard, refreshes, unconvertible, type Manifest } from "@sunshine/strategy/package";
import { whyOf } from "./record.ts";
import { dueOf, MOST_TRIES, onward, timetableOf, tried, untilNext } from "./timetable.ts";
import type { Action, EndedOrder, Todo } from "../store/things.ts";
import { iso, plus, sleep } from "../util.ts";
import type { Held, Run } from "./held.ts";

const START = "start";
const ENDED = "orderEnded";
/** What is sent again until the strategy took it: its orders hang on it. */
const INSISTS = [START, ENDED];

export class Todos {
  readonly #held: Held;
  constructor(held: Held) {
    this.#held = held;
  }

  /** Something for the strategy to do, kept until it has done it, across restarts too. */
  give(id: string, action: Action, request?: string): void {
    const run = this.#held.get(id);
    // How an order ended is all that one hears that was taken off.
    if (run === null) return;
    if (["finishing", "off"].includes(run.state) && action.type !== ENDED) return;
    const todo: Todo = [action, 0];
    if (request !== undefined) todo.push(request);
    run.data.todo.push(todo);
    this.#held.store.save(run);
    this.#held.live.get(id)?.wake.ring();
  }

  /** What 刷新 sends, now and not when the clock next says so. Each is given it as the press of a
   * button is, and the last answers for all. Returns why not, or an empty text. */
  again(id: string, m: Manifest, request: string): string {
    const names = refreshes(m);
    if (!names.length) return "它没有定时去做的事，没有可以刷新的";
    const last = names.length - 1;
    names.forEach((type, i) => this.give(id, { type }, i === last ? request : undefined));
    return "";
  }

  /** How an order of its own ended. It may be said twice, once as it ended and once more when the
   * strategy starts anew and asks. */
  heard(id: string, order: EndedOrder): void {
    const action = { type: ENDED, order };
    const run = this.#held.get(id);
    if (run === null || !this.#held.versions.readable(run.data.version)) return;
    const same = JSON.stringify(action);
    if (run.data.todo.some(([waits]) => JSON.stringify(waits) === same)) return;
    this.give(id, action);
  }

  /** The first it is sent in every process, whatever waits. */
  greet(id: string): void {
    const run = this.#held.the(id);
    const rest = run.data.todo.filter(([action]) => action.type !== START);
    run.data.todo = [[{ type: START }, 0], ...rest];
    this.#held.store.save(run);
  }

  /** Whether something waits that it has to take in before it may go: that it started, or how an
   * order ended. */
  insists(id: string): boolean {
    return this.#held.the(id).data.todo.some(([a, tries]) => INSISTS.includes(a.type) && !tries);
  }

  /** Makes its timetable when it was just put on, from its manifest. The times an engine of before
   * kept for it stay. */
  wind(id: string, m: Manifest): void {
    const run = this.#held.the(id);
    // One that was taken off only hears how its orders end: nothing comes by the clock.
    if (run.data.timetable !== undefined || run.state === "finishing") return;
    run.data.timetable = timetableOf(m, this.#held.store.now(), run.data.timers);
    delete run.data.timers;
    // Not skipped without a word: an every of before that no cron can say no longer comes.
    for (const [name, said] of unconvertible(m))
      this.#held.write(id, "warning", `${name} 的 every "${said}" 换算不成 cron，它不再定时运行`);
    this.#held.store.save(run);
  }

  /** What to do now: the first thing that waits, else the timed action that is due, by its name; or
   * in how many seconds there will be something. A timed action moves on once its call is stored, so
   * neither a restart nor a fall loses it. */
  next(id: string): Todo | string | number {
    const { store } = this.#held;
    const run = this.#held.the(id);
    const { todo, timetable = {} } = run.data;
    const now = store.now();
    const left = (at: string): number => (Date.parse(at) - now.getTime()) / 1000;
    if (run.state === "finishing") {
      const hears = todo.filter(([action]) => INSISTS.includes(action.type));
      // Not more than a second: that an order is to be signed again is told nobody.
      return (
        hears.find((t) => t[3] === undefined || left(t[3]) <= 0) ??
        Math.min(1, ...hears.map((t) => left(t[3]!)))
      );
    }
    const ready = todo.find((t) => t[3] === undefined || left(t[3]) <= 0);
    if (ready) return ready;
    const due = dueOf(timetable, now);
    if (due !== null) return due;
    const until = untilNext(timetable, now);
    return Math.min(
      this.#held.config.pace.sleep,
      ...todo.map((t) => left(t[3]!)),
      ...(until === null ? [] : [until]),
    );
  }

  /** Counts a try of a timed action before it is made, as `tryFirst` does: a process that falls at it
   * is not started on it for ever. The third that fell is given up, and it comes at its next time. */
  tryTimed(id: string, name: string): boolean {
    const run = this.#held.the(id);
    const d = run.data;
    const entry = d.timetable?.[name];
    if (entry === undefined) return false;
    if (entry.tries >= MOST_TRIES) {
      this.#held.write(id, "error", `given up: ${name}, at ${entry.next}`);
      d.timetable = onward(d.timetable!, name, this.#held.store.now());
      this.#held.store.save(run);
      return false;
    }
    d.timetable = tried(d.timetable!, name);
    this.#calling(run, { type: name }, true);
    this.#held.store.save(run);
    return true;
  }

  /** A timed action's call raised, or what it did could not be stored: it comes at its next time. */
  timedFailed(id: string, name: string): void {
    const run = this.#held.the(id);
    if (run.data.timetable === undefined) return;
    run.data.timetable = onward(run.data.timetable, name, this.#held.store.now());
    this.#held.store.save(run);
  }

  /** Counts a try before it is made: what brings the process down is not tried for ever. A command
   * is run once at most, what comes at a time of day up to three times. That it started and how an
   * order ended is told until it was taken in, ever more seldom. */
  tryFirst(id: string, next: Todo): boolean {
    const run = this.#held.the(id);
    const { todo } = run.data;
    const m = run.data.manifest;
    const [first] = todo.splice(
      todo.findIndex((t) => JSON.stringify(t) === JSON.stringify(next)),
      1,
    ) as [Todo];
    todo.unshift(first);
    if (INSISTS.includes(first[0].type)) {
      const rest = Math.min(300, 2 ** first[1]);
      first[2] ??= null;
      first[3] = iso(plus(this.#held.store.now(), rest));
    } else if (first[1] >= (first[2] || heard(m).includes(first[0].type) ? 1 : 3)) {
      this.#held.write(id, "error", `given up: ${JSON.stringify(first[0]).slice(0, 200)}`);
      this.#dropFirst(id, "它执行到一半挂了");
      return false;
    }
    first[1] += 1;
    this.#calling(run, first[0], false);
    this.#held.store.save(run);
    return true;
  }

  /** The call about to begin, stored with the try that counts it (RunData `calling`). */
  #calling(run: Run, action: Action, timed: boolean): void {
    const [title, why] = whyOf(run.data.manifest, action, timed);
    run.data.calling = { title, why, at: iso(this.#held.store.now()) };
  }

  /** It raised. What it is to take in stays and is told again. */
  failFirst(id: string, why: string): void {
    if (this.#held.the(id).data.todo[0]![3] === undefined) this.#dropFirst(id, why);
  }

  #dropFirst(id: string, why: string): void {
    const run = this.#held.the(id);
    this.ended(run, false, `没有做成：${why}`);
    this.#held.store.save(run);
  }

  /** Crosses the first thing off. What came of a command is kept for who asked, across a restart
   * too, so that asking again never runs it again. */
  ended(run: Run, ok: boolean, text: string): void {
    const request = run.data.todo.shift()?.[2];
    if (!request) return;
    const came = Object.entries({
      ...run.data.cameOf,
      [request]: [ok, text] as [boolean, string],
    });
    run.data.cameOf = Object.fromEntries(came.slice(-20));
    // Whoever waits looks once this is stored.
    queueMicrotask(() => this.#held.came.ring());
  }

  /** What a command came to, once it did or the owner has waited long enough. */
  async cameOf(id: string, request: string): Promise<[ok: boolean, text: string]> {
    const { config, tasks, came } = this.#held;
    const late = sleep(config.pace.command, tasks.signal).then(() => true);
    late.catch(() => {});
    for (;;) {
      const rung = came.next.then(() => false);
      const found = this.#held.the(id).data.cameOf?.[request];
      if (found) return found;
      if (await Promise.race([rung, late])) return [true, "它收到了，还没有做完。结果看它的页面"];
    }
  }
}
