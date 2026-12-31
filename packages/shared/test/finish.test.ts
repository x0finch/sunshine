import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

const script = join(import.meta.dirname, "../../../scripts/finish.ts");
let repo = "";
let session = "";

/** A repository of its own. The checks are stood in for: they fail while a file says "broken". */
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "finish-"));
  session = randomUUID();
  mkdirSync(join(repo, "scripts"));
  mkdirSync(join(repo, "node_modules"));
  mkdirSync(join(repo, "bin"));
  cpSync(script, join(repo, "scripts/finish.ts"));
  const check =
    '#!/bin/sh\necho "$(basename "$0") $*" >> ran.log\n! grep -rn broken apps packages\n';
  for (const tool of ["bun", "bunx"]) {
    writeFileSync(join(repo, "bin", tool), check);
    chmodSync(join(repo, "bin", tool), 0o755);
  }
  change(".gitignore", "node_modules\nbin\nran.log\n");
  change("apps/api/src/a.ts", "fine");
  change("packages/shared/src/b.ts", "fine");
  git("init", "-q");
  commit();
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(tmpdir(), `sunshine-finish-${session}.json`), { force: true });
});

const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
function commit() {
  git("add", "--all");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "a change");
}
function change(path: string, text: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}
/** Why the agent may not stop, or nothing. */
function at(moment: string, event: object = {}): string {
  const output = execFileSync(process.execPath, [join(repo, "scripts/finish.ts"), moment], {
    input: JSON.stringify({ session_id: session, ...event }),
    env: { ...process.env, PATH: `${join(repo, "bin")}${delimiter}${process.env.PATH}` },
    encoding: "utf8",
  });
  if (!output) return "";
  const { decision, reason } = JSON.parse(output);
  expect(decision).toBe("block");
  return reason;
}
function ran(): string[] {
  const log = join(repo, "ran.log");
  const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : [];
  rmSync(log, { force: true });
  return lines;
}

it("nothing is run when no code changed", () => {
  at("begin");
  expect(at("check")).toBe("");
  change("README.md", "words");
  expect(at("check")).toBe("");
  expect(ran()).toEqual([]);
});

it("a change is checked with the tests of what it touches, once", () => {
  at("begin");
  change("apps/api/src/a.ts", "better");
  expect(at("check")).toBe("");
  expect(ran()).toEqual(["bun run --filter @sunshine/api test", "bunx vp check"]);
  expect(at("check")).toBe("");
  expect(ran()).toEqual([]);
});

it("a file that is new, and a change that is committed already, are checked too", () => {
  at("begin");
  change("packages/shared/src/new.ts", "broken");
  expect(at("check")).toContain("new.ts");
  commit();
  expect(at("check")).toContain("new.ts");
});

it("what is staged stays as it was", () => {
  at("begin");
  change("apps/api/src/a.ts", "better");
  at("check");
  expect(git("diff", "--cached", "--name-only")).toBe("");
});

it("the agent goes on while it fails, and may stop once it is right", () => {
  at("begin");
  change("apps/api/src/a.ts", "broken");
  expect(at("check")).toContain("Put it right");
  change("apps/api/src/a.ts", "right");
  expect(at("check")).toBe("");
});

it("what fails is not forgotten when the owner writes in between", () => {
  at("begin");
  change("apps/api/src/a.ts", "broken");
  at("check");
  at("begin");
  expect(at("check")).toContain("Put it right");
});

it("after three tries it is let go, and told to say what fails", () => {
  at("begin");
  change("apps/api/src/a.ts", "broken");
  expect(at("check")).toContain("Put it right");
  expect(at("check")).toContain("Put it right");
  expect(at("check")).toContain("tell the owner");
  expect(at("check")).toBe("");
});

it("an agent that waits for something in the background is not checked yet", () => {
  at("begin");
  change("apps/api/src/a.ts", "broken");
  expect(at("check", { background_tasks: [{ id: "1" }] })).toBe("");
  expect(at("check")).toContain("Put it right");
});
