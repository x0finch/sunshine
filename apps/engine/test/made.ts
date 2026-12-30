// Keeps which transitions the engine really made while the tests ran, and compares them at the end
// with what the machines define. A part of the tests cannot make them all, so only a run of
// everything is compared.
import { afterAll } from "bun:test";
import { readdirSync } from "node:fs";
import { basename } from "node:path";
import { MACHINES, type MachineName } from "@sunshine/shared/machine";
import { Store } from "../src/store/store.ts";

const made = new Set<string>();
const files = new Set<string>();
const scenes = { written: 0, played: 0 };
const name = (machine: string, state: string, event: string, guard?: string): string =>
  [machine, state, event, guard ?? "always"].join(" ");

/** Counts a scene that is written, and gives what to call when it is played. */
export function scene(): () => void {
  files.add(basename(Bun.main));
  scenes.written++;
  return () => {
    scenes.played++;
  };
}

/** Steps made in here were not made by an engine as it runs. */
export const besides = { on: false };

// oxlint-disable-next-line typescript/unbound-method
const step = Store.prototype.step;
Store.prototype.step = function (machine, state, event, guards) {
  const found = step.call(this, machine, state, event, guards);
  if (found !== null && !besides.on) {
    const t = MACHINES[machine].transitions.find(
      (x) => x.from.includes(state) && x.on === event && (!x.when || guards?.[x.when]),
    )!;
    made.add(name(machine, state, event, t.when));
  }
  return found;
};

afterAll(() => {
  const all = readdirSync(import.meta.dirname).filter((f) => f.endsWith(".test.ts"));
  if (!all.every((f) => files.has(f)) || scenes.played < scenes.written) return;
  const defined = (Object.keys(MACHINES) as MachineName[])
    .filter((m) => MACHINES[m].owner === "engine")
    .flatMap((m) =>
      MACHINES[m].transitions.flatMap((t) => t.from.map((s) => name(m, s, t.on, t.when))),
    );
  const never = defined.filter((t) => !made.has(t));
  if (never.length) throw new Error(`never made by any test:\n${never.sort().join("\n")}`);
  console.log(`all ${defined.length} transitions of the engine's machines were made`);
});
