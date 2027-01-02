// Which drills a change touches: `git diff --name-only <base> | node scripts/drills_for.ts`. Prints
// the files to run, one a line, or nothing. CI runs all of
// them, and only for a pull request with the label `rehearsal`.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ALL = readdirSync(new URL("../apps/e2e/test/", import.meta.url))
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => f.replace(".test.ts", ""))
  .sort();

// One subject each, in as many files as it takes for all of them to be done in two minutes.
const APP = ["app", "looks", "moves", "opening"];
const KEYS = ["keys", "rekeyed"];
const MACHINES = ["questions", "signing"];
const ORDERS = ["orders", "restarts", "stops", "unanswered", "undelivered", "waiting"];
const STRATEGIES = ["agents", "ownPage", "runs", "strategies", "strategyPage"];

// The first line that fits decides. What none names could touch anything, so it runs all.
const NEEDS: [RegExp, string[]][] = [
  [/^apps\/e2e\/test\/(\w+)\.test\.ts$/, ["$1"]],
  // The stand-in for OKX that every drill trades with, and the engine and the Worker as the drills
  // start them.
  [/^apps\/engine\/test\/(okx|main)\.ts$|^apps\/api\/test\/main\.ts$/, ALL],
  [/\.md$|^\.claude\/|^apps\/[^/]+\/test\/|^packages\/[^/]+\/test\//, []],
  [/^\.github\/workflows\/drills\.yml$|^scripts\/drills_for\.ts$/, ALL],
  [/^\.github\/|^scripts\/|^apps\/engine\/(Dockerfile|fly\.toml|\.env\.example)$/, []],

  [/^apps\/console\/src\/(routes\/versions|parts\/(code|highlight))/, ["versions", ...APP]],
  [/^apps\/console\/src\/(routes\/keys|parts\/keys)/, [...KEYS, "versions", ...APP]],
  [/^apps\/console\/src\/(routes\/orders|parts\/rows)/, [...ORDERS, ...APP]],
  [
    /^apps\/console\/src\/(routes\/(strategies|runs)|timetable|parts\/(own-page|sandbox|value|areas|strategy-menu))/,
    [...STRATEGIES, ...APP],
  ],
  [
    /^apps\/console\/src\/(routes\/(people|login|setup|invite)|parts\/(door|copy|connect))/,
    ["people", ...APP],
  ],
  [/^apps\/console\/src\/(routes\/(index|notices|settings)|parts\/(fresh|seen)|glass\/)/, APP],
  [/^apps\/console\/src\/parts\/push/, ["pushed"]],
  [/^apps\/page\/|^packages\/signing\/src\/alone/, ["ownPage", "strategyPage"]],
  [/^packages\/signing\//, [...MACHINES, ...ORDERS, ...KEYS]],
  [/^apps\/console\/src\/parts\/confirm/, [...MACHINES, ...STRATEGIES]],
  [
    /^apps\/console\/src\/(moves|places|begin|machine|launch|offline\/)|^apps\/console\/src\/parts\/(opening|away)/,
    APP,
  ],
  [/^apps\/console\/(public|scripts)\//, APP],
  [/^apps\/console\/src\/sign\/(add|use)-key/, KEYS],
  [/^apps\/console\/src\/sign\/sign-order/, [...MACHINES, ...ORDERS, ...KEYS]],

  [/^apps\/api\/src\/(mcp|guide|example)\.ts$/, [...STRATEGIES, "people"]],
  [/^apps\/api\/src\/push\.ts$/, ["pushed"]],
  [/^apps\/api\/src\/passkeys\.ts$/, ["people", ...MACHINES]],
  [/^apps\/engine\/src\/(orders\/|door\.ts)/, [...ORDERS, ...KEYS]],
  [/^packages\/capabilities\/src\/okx\//, [...ORDERS, ...KEYS]],
  [/^apps\/engine\/src\/keys\//, [...KEYS, ...ORDERS]],
  [/^apps\/engine\/src\/versions\//, ["versions"]],
  [/^apps\/engine\/src\/(runs|box)\//, [...STRATEGIES, ...ORDERS]],
  [
    /^apps\/(engine\/src\/notify|api\/src\/(tell|messages))\.ts$/,
    [...APP, ...STRATEGIES, "pushed"],
  ],
  [/^apps\/engine\/src\/watchdog\.ts$/, APP],
  [/^apps\/engine\/packages\//, STRATEGIES],
];

export function drillsFor(changed: string[]): string[] {
  const run = new Set<string>();
  for (const path of changed) {
    const rule = NEEDS.find(([fits]) => fits.test(path));
    const names = rule?.[1] ?? ALL;
    for (const n of names) run.add(n === "$1" ? rule![0].exec(path)![1]! : n);
  }
  // A file of drills that was removed is no longer there to run.
  return [...run].filter((n) => ALL.includes(n)).sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const changed = readFileSync(0, "utf8").split("\n").filter(Boolean);
  for (const n of drillsFor(changed)) console.log(`test/${n}.test.ts`);
}
