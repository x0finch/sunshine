import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";

const script = join(import.meta.dirname, "../../../scripts/tests_for.ts");

/** The slow tests CI runs for a change, of those there are. */
function testsFor(...changed: string[]): string[] {
  const input = changed.join("\n");
  const printed = execFileSync(process.execPath, [script], { input, encoding: "utf8" });
  return ["api", "engine", "page"].filter((part) => printed.includes(`${part}=true\n`));
}

it("what no slow test reads runs none", () => {
  expect(testsFor("CLAUDE.md", "apps/engine/NOTES.md", "scripts/rules.ts")).toEqual([]);
  expect(testsFor("apps/console/src/api.ts")).toEqual([]);
});

it("a part runs its own", () => {
  expect(testsFor("apps/api/src/tell.ts")).toEqual(["api"]);
  expect(testsFor("apps/engine/test/orders.test.ts")).toEqual(["engine"]);
  expect(testsFor("apps/page/src/shell.ts")).toEqual(["page"]);
});

it("a shared part runs those of everything that uses it, also through another", () => {
  expect(testsFor("packages/shared/src/requests.ts")).toEqual(["api", "engine"]);
  // Read by packages/shared, which both of them use.
  expect(testsFor("contracts/machines/order.json")).toEqual(["api", "engine"]);
  // The engine's tests alone read it, and its package.json does not say so.
  expect(testsFor("packages/signing/src/envelopes.ts")).toEqual(["engine"]);
});

it("what could touch anything runs all, and so does being told nothing", () => {
  const all = ["api", "engine", "page"];
  expect(testsFor("bun.lock")).toEqual(all);
  expect(testsFor(".github/workflows/ci.yml")).toEqual(all);
  expect(testsFor("a-file-nobody-knows.toml")).toEqual(all);
  expect(testsFor("CLAUDE.md", "tsconfig.base.json")).toEqual(all);
  expect(testsFor()).toEqual(all);
});
