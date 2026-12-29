// Who hears of what changed. What is said is a transition of a machine in contracts/machines and nothing
// else: the store says each one once, in the transaction that stores it, and knows nobody who listens; all who do are in listeners.ts. There is no store of its own here:
// a listener only stores what is to follow (a report, a message, something for a strategy to do), and
// that is delivered from there, across restarts too.
import { MACHINES } from "@sunshine/shared/machine";
import type { Kind, Thing } from "./things.ts";

/** The event of a thing that was not there before. */
export const CREATED = "CREATED";

export interface Change<K extends Kind = Kind> {
  thing: Thing<K>;
  event: string;
  /** The state before; empty for one that was just created. */
  from: string;
  effects: string[];
}
/** Which changes of a machine, by its own names. Nothing named: all of them. */
export interface When {
  event?: string;
  /** Something the transition has in its `do`. */
  effect?: string;
  /** The state it led to. */
  to?: string;
}
type Hear<K extends Kind> = (change: Change<K>) => void;
interface Listener<K extends Kind = Kind> {
  who: string;
  when: When;
  hear: Hear<K>;
}
/** Raises for a name the machine does not have: a listener that could never hear anything. */
function known(machine: Kind, { event, effect, to }: When): void {
  const { events, states, transitions } = MACHINES[machine];
  const effects = transitions.flatMap((t) => t.do ?? []);
  if (event !== undefined && event !== CREATED && !Object.hasOwn(events, event))
    throw new Error(`${machine} has no event ${event}`);
  if (effect !== undefined && !effects.includes(effect))
    throw new Error(`${machine} does no ${effect}`);
  if (to !== undefined && !Object.hasOwn(states, to))
    throw new Error(`${machine} has no state ${to}`);
}

export class Bus {
  readonly #within = new Map<Kind, Listener[]>();
  readonly #after = new Map<Kind, Listener[]>();

  #add<K extends Kind>(
    to: Map<Kind, Listener[]>,
    ...[machine, who, when, hear]: [K, string, When, Hear<K>]
  ): void {
    known(machine, when);
    // It is only ever given changes of this machine.
    const listener = { who, when, hear } as unknown as Listener;
    to.set(machine, [...(to.get(machine) ?? []), listener]);
  }
  /** Hears of it before it is stored for good: what it stores counts with the change or not at all. */
  on<K extends Kind>(machine: K, who: string, when: When, hear: Hear<K>): void {
    this.#add(this.#within, machine, who, when, hear);
  }
  /** Hears of it once it is stored: for what cannot be taken back, such as starting a process. */
  after<K extends Kind>(machine: K, who: string, when: When, hear: Hear<K>): void {
    this.#add(this.#after, machine, who, when, hear);
  }
  heardBy(change: Change): { within: Listener[]; after: Listener[] } {
    const { machine, state } = change.thing;
    const meant = ({ when }: Listener): boolean =>
      (when.event === undefined || when.event === change.event) &&
      (when.effect === undefined || change.effects.includes(when.effect)) &&
      (when.to === undefined || when.to === state);
    const of = (all: Map<Kind, Listener[]>): Listener[] => (all.get(machine) ?? []).filter(meant);
    return { within: of(this.#within), after: of(this.#after) };
  }
}
