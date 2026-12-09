import type { DiffLine } from "@/lib/code-diff";

const MARK: Record<DiffLine["kind"], string> = { add: "+", remove: "−", same: " ", hunk: "" };
const TONE: Record<DiffLine["kind"], string> = {
  add: "text-foreground font-medium",
  remove: "text-destructive",
  same: "text-muted-foreground",
  hunk: "text-muted-foreground/70",
};

/** File text as it is, scrolled sideways rather than wrapped, so indentation reads true. */
export function CodeText(props: { text: string }) {
  return (
    <pre className="overflow-x-auto font-mono text-xs leading-5 whitespace-pre text-foreground">
      {props.text}
    </pre>
  );
}

export function DiffView(props: { lines: DiffLine[] }) {
  return (
    <pre className="overflow-x-auto font-mono text-xs leading-5 whitespace-pre">
      {props.lines.map((l, i) => (
        // Lines never reorder: the index is the line's place in the diff.
        <span key={i} className={`block ${TONE[l.kind]}`}>
          {l.kind === "hunk" ? l.text : `${MARK[l.kind]} ${l.text}`}
        </span>
      ))}
    </pre>
  );
}
