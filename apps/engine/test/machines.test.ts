// What the engine's storage makes of the state machines it owns.
import { expect, test } from "bun:test";
import { MACHINES, type MachineName } from "@sunshine/shared/machine";
import type { StoredThing } from "@sunshine/shared/records";
import { Store, type Loaded } from "../src/store/store.ts";
import type { Kind } from "../src/store/things.ts";
import { besides, scene } from "./made.ts";

const AT = new Date("2026-01-01T00:00:00Z");
const OURS = (Object.keys(MACHINES) as MachineName[]).filter(
  // Reports on their way are rows of the outbox and no things.
  (m) => MACHINES[m].owner === "engine" && m !== "upload" && m !== "line" && m !== "enginePass",
) as Kind[];

for (const name of OURS) {
  const played = scene();
  test(`every event in every state moves as defined or leaves no trace: ${name}`, () => {
    played();
    besides.on = true;
    /** What the frontend keeps is all an engine that starts has. */
    const loaded = (generation: number, things: StoredThing[], rows: Loaded["history"]["rows"]) => {
      const store = new Store(() => AT);
      const history = { machines: [name], rows };
      const steps: Record<string, number> = {};
      for (const r of rows) steps[`${name}/${r.id}`] = (steps[`${name}/${r.id}`] ?? 0) + 1;
      store.load({
        generation,
        things,
        history,
        steps,
        counters: {},
        packages: [],
        lastPackage: 0,
      });
      return store;
    };
    try {
      const m = MACHINES[name];
      const rules = m.transitions;
      const guards = [null, ...new Set(rules.flatMap((t) => (t.when ? [t.when] : [])))];
      const cases = Object.keys(m.states).flatMap((state) =>
        Object.keys(m.events).flatMap((event) => guards.map((guard) => ({ state, event, guard }))),
      );
      const idOf = (c: (typeof cases)[number]): string => `${c.state} ${c.event} ${c.guard}`;
      const first = cases.map((c) => ({ machine: name, id: idOf(c), state: c.state, data: {} }));
      let store = loaded(1, first, []);
      const expected = cases.map((c) => {
        const { state, event, guard } = c;
        const effects = store.move(
          store.the(name, idOf(c)),
          event,
          guard ? { [guard]: true } : {},
          { said: "yes" } as object,
        );
        const fits = rules.filter((t) => t.from.includes(state) && t.on === event);
        // The guarded rule, where its guard holds, comes before the one without.
        const rule = fits.find((t) => t.when === guard) ?? fits.find((t) => !t.when);
        expect(effects).toEqual(rule ? (rule.do ?? []) : null);
        const to = rule?.to ?? state;
        return {
          id: idOf(c),
          state: to,
          data: rule ? { said: "yes" } : {},
          history: to === state ? [] : [[event, to]],
        };
      });
      const sent = store.takeUploads(10_000, 1e9);
      store.close();

      // Read again as after a restart, from what reached the frontend.
      const kept = new Map(first.map((t) => [t.id, t]));
      const said = (kind: string) =>
        sent.filter((u) => u.kind === kind).map((u) => u.data as unknown as Record<string, any>);
      for (const t of said("thing"))
        kept.set(t.id.slice(name.length + 1), {
          ...{ machine: name, id: t.id.slice(name.length + 1), state: t.state, data: t.data },
        });
      const lines = said("transition").map((t) => ({
        machine: name,
        id: t.id,
        event: t.event,
        to: t.to,
      }));
      store = loaded(2, [...kept.values()], lines);
      const found = expected.map(({ id }) => {
        const { state, data } = store.the(name, id);
        return { id, state, data, history: store.history(name, id) };
      });
      expect(found as unknown).toEqual(expected);
      const told = said("transition");
      expect(told.map((t) => `${t.id} ${t.to} ${t.at}`)).toEqual(
        expected
          .filter((e) => e.history.length)
          .map((e) => `${e.id} ${e.state} ${AT.toISOString()}`),
      );
      store.close();
    } finally {
      besides.on = false;
    }
  });
}
