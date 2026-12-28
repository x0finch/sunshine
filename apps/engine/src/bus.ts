// Who hears of what changed. The store says each change of a state once, in the transaction that stores
// it, and knows nobody who listens; all who do are in listeners.ts. There is no store of its own here:
// a listener only stores what is to follow (a report, a message, something for a strategy to do), and
// that is delivered from there, across restarts too.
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
type Hear<K extends Kind> = (change: Change<K>) => void;
interface Listener<K extends Kind = Kind> {
  who: string;
  hear: Hear<K>;
}

export class Bus {
  readonly #within = new Map<Kind, Listener[]>();
  readonly #after = new Map<Kind, Listener[]>();

  #add<K extends Kind>(to: Map<Kind, Listener[]>, machine: K, who: string, hear: Hear<K>): void {
    // It is only ever given changes of this machine.
    const listener = { who, hear } as unknown as Listener;
    to.set(machine, [...(to.get(machine) ?? []), listener]);
  }
  /** Hears of it before it is stored for good: what it stores counts with the change or not at all. */
  on<K extends Kind>(machine: K, who: string, hear: Hear<K>): void {
    this.#add(this.#within, machine, who, hear);
  }
  /** Hears of it once it is stored: for what cannot be taken back, such as starting a process. */
  after<K extends Kind>(machine: K, who: string, hear: Hear<K>): void {
    this.#add(this.#after, machine, who, hear);
  }
  heardBy(change: Change): { within: Listener[]; after: Listener[] } {
    const { machine } = change.thing;
    return { within: this.#within.get(machine) ?? [], after: this.#after.get(machine) ?? [] };
  }
}
