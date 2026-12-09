// What changed between two code bundles, file by file, for a human to read before approving.
// Line differences come from the `diff` package (Myers); nothing here decides anything.
import { structuredPatch } from "diff";

export type Files = Record<string, string>;

export interface DiffLine {
  kind: "add" | "remove" | "same" | "hunk";
  text: string;
}

export interface FileDiff {
  path: string;
  state: "added" | "removed" | "changed" | "same";
  added: number;
  removed: number;
  /** The difference from the approved version; empty for a file that is the same. */
  lines: DiffLine[];
  /** The file as submitted, or as approved for a file this version removes. */
  text: string;
}

const KIND: Record<string, DiffLine["kind"]> = { "+": "add", "-": "remove", " ": "same" };

export function textDiff(before: string, after: string): DiffLine[] {
  const lines: DiffLine[] = [];
  for (const h of structuredPatch("", "", before, after, "", "", { context: 3 }).hunks) {
    lines.push({
      kind: "hunk",
      text: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`,
    });
    for (const l of h.lines) {
      // "\ No newline at end of file" is about the line before it, not a line of the file.
      if (l.startsWith("\\")) lines.push({ kind: "hunk", text: l.slice(2) });
      else lines.push({ kind: KIND[l[0] ?? " "] ?? "same", text: l.slice(1) });
    }
  }
  return lines;
}

const count = (lines: DiffLine[], kind: DiffLine["kind"]) =>
  lines.filter((l) => l.kind === kind).length;

/** Every file of either bundle, changed ones first; `approved` is null for a first version. */
export function bundleDiff(next: Files, approved: Files | null): FileDiff[] {
  const before = approved ?? {};
  const paths = [...new Set([...Object.keys(next), ...Object.keys(before)])].sort();
  const out = paths.map((path): FileDiff => {
    const [a, b] = [before[path], next[path]];
    const state =
      a === undefined ? "added" : b === undefined ? "removed" : a === b ? "same" : "changed";
    const lines = state === "same" ? [] : textDiff(a ?? "", b ?? "");
    return {
      path,
      state,
      added: count(lines, "add"),
      removed: count(lines, "remove"),
      lines,
      text: b ?? a ?? "",
    };
  });
  return [...out.filter((f) => f.state !== "same"), ...out.filter((f) => f.state === "same")];
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, sorted(v)]),
  );
}

/** A settings object as text with a fixed key order, so equal objects read and diff equal. */
export const settingsText = (settings: unknown) => `${JSON.stringify(sorted(settings), null, 2)}\n`;
