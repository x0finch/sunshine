import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

const root = join(import.meta.dirname, "../../..");
let session = "";
beforeEach(() => {
  session = randomUUID();
});
afterEach(() => {
  at("forget");
});

/** What the agent is shown at a moment, as Claude Code reads it. */
function at(moment: string, event: object = {}): string {
  const input = JSON.stringify({ session_id: session, ...event });
  const script = join(root, "scripts/rules.ts");
  const output = execFileSync(process.execPath, [script, moment], { input, encoding: "utf8" });
  return output ? JSON.parse(output).hookSpecificOutput.additionalContext : "";
}
const file = (path: string) => ({ tool_input: { file_path: `/repo/${path}` } });
const command = (text: string) => ({ tool_input: { command: text } });
const textOf = (path: string) => readFileSync(join(root, path), "utf8");

it("CLAUDE.md is shown before the first tool of each message, and not again until the next", () => {
  expect(at("work")).toContain(textOf("CLAUDE.md"));
  expect(at("work")).toBe("");
  at("message", { prompt: "继续\n下一步" });
  expect(at("work")).toContain(textOf("CLAUDE.md"));
});

it("CODING.md is shown once, when code is first touched, by a tool or a command", () => {
  expect(at("code", file("README.md"))).toBe("");
  expect(at("code", command("cat apps/api/src/tell.ts"))).toContain(textOf("CODING.md"));
  at("message", { prompt: "继续" });
  expect(at("code", file("apps/api/src/tell.ts"))).toBe("");
});

it("DESIGN.md and PAGES.md are shown once, when a page is first touched", () => {
  expect(at("page", file("apps/api/src/tell.ts"))).toBe("");
  const shown = at("page", file("packages/kit/src/mark.tsx"));
  expect(shown).toContain(textOf("apps/console/DESIGN.md"));
  expect(shown).toContain(textOf("apps/console/PAGES.md"));
  expect(at("page", file("apps/console/src/api.ts"))).toBe("");
});

it.each(["评审一下", "帮我审计", "Review this", "看一下 pr188"])(
  "REVIEW.md is shown each time a review is asked for: %s",
  (prompt) => {
    expect(at("message", { prompt })).toContain(textOf("REVIEW.md"));
    expect(at("message", { prompt })).toContain(textOf("REVIEW.md"));
  },
);

it("REVIEW.md is not shown for anything else", () => {
  expect(at("message", { prompt: "把按钮改大一点" })).toBe("");
});

it("after a compaction each is shown again", () => {
  const page = file("apps/console/src/api.ts");
  for (const moment of ["work", "code", "page"]) at(moment, page);
  at("forget");
  for (const moment of ["work", "code", "page"]) expect(at(moment, page)).not.toBe("");
});

it("what is shown at one moment is short enough to be shown whole", () => {
  // Claude Code puts a longer text in a file and shows only how it begins.
  expect(at("page", file("apps/console/src/api.ts")).length).toBeLessThan(10_000);
});
