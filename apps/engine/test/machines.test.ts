// What the engine's storage makes of the state machines it owns.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { MACHINES, type MachineName } from "@sunshine/shared/machine";
import { Store } from "../src/store/store.ts";
import type { Kind } from "../src/store/things.ts";
import { besides, scene } from "./made.ts";
import { temporary } from "./stage.ts";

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
    const dir = temporary();
    const path = join(dir, "db");
    try {
      const m = MACHINES[name];
      const rules = m.transitions;
      const guards = [null, ...new Set(rules.flatMap((t) => (t.when ? [t.when] : [])))];
      new Store(path, () => AT).close();
      const cases = Object.keys(m.states).flatMap((state) =>
        Object.keys(m.events).flatMap((event) => guards.map((guard) => ({ state, event, guard }))),
      );
      const idOf = (c: (typeof cases)[number]): string => `${c.state} ${c.event} ${c.guard}`;
      const db = new Database(path);
      for (const c of cases)
        db.run("INSERT INTO things VALUES (?, ?, ?, '{}')", [name, idOf(c), c.state]);
      db.close();

      let store = new Store(path, () => AT);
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
      store.close();

      // Read again as after a restart.
      store = new Store(path, () => AT);
      const found = expected.map(({ id }) => {
        const { state, data } = store.the(name, id);
        return { id, state, data, history: store.history(name, id) };
      });
      expect(found as unknown).toEqual(expected);
      const told = store
        .takeUploads(10_000, 1e9)
        .map((u) => u.data as unknown as Record<string, string>);
      expect(told.map((t) => `${t.id} ${t.to} ${t.at}`)).toEqual(
        expected
          .filter((e) => e.history.length)
          .map((e) => `${e.id} ${e.state} ${AT.toISOString()}`),
      );
      store.close();
    } finally {
      besides.on = false;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
