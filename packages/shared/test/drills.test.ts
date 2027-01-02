import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { ALL, drillsFor } from "../../../scripts/drills_for.ts";

it("a change runs the drills of what it touches, and all of them when that is not known", () => {
  expect(drillsFor(["CLAUDE.md", "apps/engine/test/orders.test.ts"])).toEqual([]);
  expect(drillsFor(["apps/console/src/routes/keys.tsx"])).toEqual([
    "app",
    "keys",
    "looks",
    "moves",
    "opening",
    "rekeyed",
    "versions",
  ]);
  expect(drillsFor(["apps/e2e/test/orders.test.ts", "README.md"])).toEqual(["orders"]);
  expect(drillsFor(["apps/engine/src/keys/keys.ts"])).toEqual([
    ...["keys", "orders", "rekeyed", "restarts", "stops", "unanswered", "undelivered", "waiting"],
  ]);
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
  expect(ALL).toEqual([
    ...["agents", "app", "keys", "looks", "moves", "opening", "orders", "ownPage"],
    ...[
      "people",
      "pushed",
      "questions",
      "rekeyed",
      "restarts",
      "runs",
      "signing",
      "stops",
      "strategies",
      "strategyPage",
      "unanswered",
      "undelivered",
      "versions",
      "waiting",
    ],
  ]);
});
it("the workflow runs every drill there is", () => {
  const workflow = new URL("../../../.github/workflows/drills.yml", import.meta.url);
  const machines = readFileSync(workflow, "utf8").matchAll(/ files: ([\w ]+) \}/g);
  const listed = [...machines].flatMap(([, files]) => files!.split(" "));
  // Each once: a file named for two machines would run twice, and one left out not at all.
  expect(listed.sort()).toEqual(ALL);
});
