// Which parts of the repository a change can break, so that CI runs the slow tests of those only:
//
//   git diff --name-only --no-renames <base> | node scripts/tests_for.ts
//
// Prints `<part>=true` or `<part>=false` for each, as a step of a workflow takes its outputs. With
// `--ci` it asks git itself: for what the pull request changes, and anywhere else for all.
//
// A part is affected by its own files and by whatever they use, themselves or through another. What
// they use is read from the paths and package names in them, so nothing has to be listed here. A file
// that belongs to no part could touch anything.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const text = (path: string) => readFileSync(join(root, path), "utf8");

/** What no test that takes long reads: words, and commands with tests of their own. */
const harmless =
  /\.(md|png)$|^\.claude\/|^\.gitignore$|^\.github\/CODEOWNERS$|^scripts\/(?!tests_for)/;
const partOf = (path: string) => /^((apps|packages)\/[^/]+|contracts)(?=\/)/.exec(path)?.[0];

/** A part, or its tests: what only the tests use is nothing to whoever uses the part. */
function pieceOf(path: string): string | undefined {
  const part = partOf(path);
  return part && path.startsWith(`${part}/test/`) ? `${part}/test` : part;
}

function usesOfPieces(): Map<string, Set<string>> {
  const options = { cwd: root, encoding: "utf8" } as const;
  const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], options);
  const files = listed.split("\n").filter((file) => partOf(file));
  const uses = new Map<string, Set<string>>();
  const partNamed = new Map<string, string>();
  for (const file of files) {
    const part = partOf(file)!;
    if (!uses.has(part)) uses.set(part, new Set());
    if (file === `${part}/package.json`) partNamed.set(JSON.parse(text(file)).name, part);
  }
  for (const part of [...uses.keys()]) uses.set(`${part}/test`, new Set([part]));
  for (const file of files) {
    if (!/\.(tsx?|css|json)$/.test(file)) continue;
    const content = text(file);
    const used = uses.get(pieceOf(file)!)!;
    for (const [, path] of content.matchAll(/["'`]((?:\.\.\/)+[^"'`\s]*)/g)) {
      const piece = pieceOf(join(dirname(file), path!));
      if (piece) used.add(piece);
    }
    for (const [name] of content.matchAll(/@sunshine\/[a-z]+/g)) {
      const part = partNamed.get(name);
      if (part) used.add(part);
    }
  }
  return uses;
}

export function affectedBy(changed: string[]): Record<string, boolean> {
  const uses = usesOfPieces();
  const touched = new Set<string>();
  for (const file of changed) {
    if (harmless.test(file)) continue;
    const piece = pieceOf(file);
    for (const each of piece ? [piece] : uses.keys()) touched.add(each);
  }
  let before = -1;
  while (touched.size > before) {
    before = touched.size;
    for (const [piece, used] of uses)
      if ([...used].some((other) => touched.has(other))) touched.add(piece);
  }
  const parts = [...uses.keys()].filter((piece) => !piece.endsWith("/test"));
  // Its tests use the part, so they are touched whenever it is.
  return Object.fromEntries(
    parts.map((part) => [part.split("/").at(-1)!, touched.has(`${part}/test`)]),
  );
}

/** On a pull request the commit checked out is its merge, and the first parent what it goes into. */
function changedInCi(): string {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return "";
  const compared = ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"];
  return execFileSync("git", compared, { cwd: root, encoding: "utf8" });
}

if (import.meta.main) {
  const inCi = process.argv.includes("--ci");
  const given = inCi ? changedInCi() : readFileSync(0, "utf8");
  const changed = given.split("\n").filter(Boolean);
  // Told of no change it cannot tell what is safe to leave out.
  const affected = affectedBy(changed.length ? changed : ["package.json"]);
  for (const [part, is] of Object.entries(affected)) console.log(`${part}=${is}`);
}
