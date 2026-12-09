import { CodeBlock } from "@sunshine/ui/components/agents/code-block";
import { FileDiff, type FileDiffLine } from "@sunshine/ui/components/agents/file-diff";
import type { ReactNode } from "react";
import type { DiffLine } from "@/lib/code-diff";

// beUI highlights these and shows the rest as plain text (Python and YAML among them).
const LANGUAGE = { json: "json", ts: "typescript", tsx: "tsx", sh: "bash" } as const;

function languageOf(path: string) {
  const ext = path.slice(path.lastIndexOf(".") + 1) as keyof typeof LANGUAGE;
  return LANGUAGE[ext] ?? "text";
}

// Taller than beUI's defaults (280 and 220): a human reads this code before approving it.
const VIEWPORT = 480;

/** A file's text as it is. `path` picks the highlighting; `name` is what the header shows. */
export function Code(props: { name: ReactNode; path: string; text: string }) {
  return (
    <CodeBlock
      filename={props.name}
      language={languageOf(props.path)}
      code={props.text}
      maxHeight={VIEWPORT}
    />
  );
}

/** Our diff lines as beUI's rows: line numbers come from each hunk's header. */
export function diffRows(lines: DiffLine[]): FileDiffLine[] {
  let oldLine = 0;
  let newLine = 0;
  return lines.map((l, i) => {
    // Lines never reorder: the index is the line's place in the diff.
    const id = String(i);
    if (l.kind === "hunk") {
      const start = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l.text);
      if (start) [oldLine, newLine] = [Number(start[1]), Number(start[2])];
      return { id, content: l.text };
    }
    if (l.kind === "add") return { id, type: "added", newLine: newLine++, content: l.text };
    if (l.kind === "remove") return { id, type: "removed", oldLine: oldLine++, content: l.text };
    return { id, oldLine: oldLine++, newLine: newLine++, content: l.text };
  });
}

/** What changed in one file since the approved version. */
export function Diff(props: { name: ReactNode; path: string; lines: DiffLine[] }) {
  return (
    <FileDiff
      file={props.name}
      lines={diffRows(props.lines)}
      language={languageOf(props.path)}
      status="complete"
      maxHeight={VIEWPORT}
    />
  );
}
