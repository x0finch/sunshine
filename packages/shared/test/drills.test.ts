import { existsSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { ALL, drillsFor } from "../../../scripts/drills_for.ts";

it("a change runs the drills of what it touches, and all of them when that is not known", () => {
  expect(drillsFor(["CLAUDE.md", "apps/engine/test/orders.test.ts"])).toEqual([]);
  expect(drillsFor(["apps/console/src/routes/keys.tsx"])).toEqual(["app", "keys", "versions"]);
  expect(drillsFor(["apps/e2e/test/orders.test.ts", "README.md"])).toEqual(["orders"]);
  expect(drillsFor(["apps/engine/src/keys.ts"])).toEqual(["keys", "orders"]);
  expect(drillsFor(["apps/engine/test/okx.ts"])).toEqual(ALL);
  expect(drillsFor(["apps/e2e/test/gone.test.ts"])).toEqual([]);
  for (const wide of ["packages/kit/src/theme.css", "apps/api/src/index.ts", "bun.lock"])
    expect(drillsFor([wide])).toEqual(ALL);
});
it("every drill named by a rule is there", () => {
  for (const name of ALL)
    expect(existsSync(new URL(`../../../apps/e2e/test/${name}.test.ts`, import.meta.url))).toBe(
      true,
    );
  expect(ALL).toEqual(["app", "keys", "machines", "orders", "people", "strategies", "versions"]);
});
