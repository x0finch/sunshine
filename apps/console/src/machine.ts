// Runs the machines of the pages themselves (contracts/machines). The state is stored first, then
// come the effects and whoever draws it.
import { initial, step, type MachineName } from "@sunshine/shared/machine";
import { useState, useSyncExternalStore } from "react";

export type Effects = Record<string, () => void>;
export class Running {
  private readonly name: MachineName;
  private effects: Effects;
  private readonly drawn = new Set<() => void>();
  state: string;
  constructor(name: MachineName, effects: Effects = {}) {
    this.name = name;
    this.effects = effects;
    this.state = initial(name);
  }
  /** What its effects do, where that changes with who shows it. */
  does(effects: Effects): void {
    this.effects = effects;
  }
  send(event: string, guards: Record<string, boolean> = {}): void {
    const from = this.state;
    const next = step(this.name, from, event, guards);
    if (next === null) return console.debug(`${this.name}: ${event} changes nothing in ${from}`);
    this.state = next.state;
    if (next.state !== from) for (const draw of this.drawn) draw();
    for (const e of next.effects) this.effects[e]!();
  }
  readonly watch = (draw: () => void): (() => void) => {
    this.drawn.add(draw);
    return () => this.drawn.delete(draw);
  };
}
/** A machine of this one component, and the state it is in. */
export function useRunning(name: MachineName): [Running, string] {
  const [machine] = useState(() => new Running(name));
  return [machine, useStateOf(machine)];
}
export const useStateOf = (m: Running): string => {
  const now = () => m.state;
  return useSyncExternalStore(m.watch, now, now);
};
