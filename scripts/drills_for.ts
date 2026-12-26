// Which drills a change needs: `git diff --name-only <base> | node scripts/drills_for.ts`. Prints
// the files to run, one a line, or nothing. A release runs all of them and does not ask; a pull
// request runs none in CI, so run these before opening one.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ALL = readdirSync(new URL("../apps/e2e/test/", import.meta.url))
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => f.replace(".test.ts", ""))
  .sort();

// The first line that fits decides. What none names could touch anything, so it runs all.
const NEEDS: [RegExp, string[]][] = [
  [/^apps\/e2e\/test\/(\w+)\.test\.ts$/, ["$1"]],
  // The stand-in for OKX that every drill trades with.
  [/^apps\/engine\/test\/okx\.ts$/, ALL],
  [/\.md$|^\.claude\/|^apps\/[^/]+\/test\/|^packages\/[^/]+\/test\//, []],
  [/^\.github\/workflows\/drills\.yml$|^scripts\/drills_for\.ts$/, ALL],
  [/^\.github\/|^scripts\/|^apps\/engine\/(Dockerfile|fly\.toml|\.env\.example)$/, []],

  [/^apps\/console\/src\/(routes\/versions|parts\/(code|highlight))/, ["versions", "app"]],
  [/^apps\/console\/src\/(routes\/keys|parts\/keys)/, ["keys", "versions", "app"]],
  [/^apps\/console\/src\/(routes\/orders|parts\/rows)/, ["orders", "app"]],
  [
    /^apps\/console\/src\/(routes\/strategies|parts\/(strategy-ui|charts|areas))/,
    ["strategies", "app"],
  ],
  [
    /^apps\/console\/src\/(routes\/(people|login|setup|invite)|parts\/(door|copy|connect))/,
    ["people", "app"],
  ],
  [
    /^apps\/console\/src\/(routes\/(index|notices|settings)|parts\/(fresh|seen|push)|glass\/)/,
    ["app"],
  ],
  [/^apps\/console\/src\/parts\/confirm/, ["machines", "strategies"]],
  [/^apps\/console\/(public|scripts)\//, ["app"]],
  [/^apps\/console\/src\/sign\/(add|use)-key/, ["keys"]],
  [/^apps\/console\/src\/(sign\/sign-order|liquid\/slide)/, ["machines", "orders", "keys"]],

  [/^apps\/api\/src\/(mcp|guide|example)\.ts$/, ["strategies", "people"]],
  [/^apps\/api\/src\/push\.ts$/, ["app"]],
  [/^apps\/api\/src\/passkeys\.ts$/, ["people", "machines"]],
  [/^apps\/engine\/src\/(orders|venue)\.ts$/, ["orders", "keys"]],
  [/^packages\/venues\/src\//, ["orders", "keys"]],
  [/^apps\/engine\/src\/keys\.ts$/, ["keys", "orders"]],
  [/^apps\/engine\/src\/(versions|syntax)\.ts$/, ["versions"]],
  [/^apps\/engine\/src\/(runs\.ts|box\.ts|inside\.ts|confine\.sh)$/, ["strategies", "orders"]],
  [/^apps\/(engine\/src\/notify|api\/src\/tell)\.ts$/, ["app", "strategies"]],
  [/^apps\/engine\/src\/watchdog\.ts$/, ["app"]],
  // No drill runs it; the engine's own tests do.
  [/^apps\/engine\/packages\/sma-strike\//, []],
  [/^apps\/engine\/packages\//, ["strategies"]],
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
