import { cn } from "@sunshine/kit/utils";
import { diffLines } from "diff";
import { FileText, PanelLeft } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Token } from "./highlight";

type Files = Record<string, string>;
type State = "added" | "changed" | "same";
interface File {
  path: string;
  state: State;
  lines: Line[];
  added: number;
  removed: number;
}
interface Line {
  kind: "add" | "remove" | "same";
  text: string;
  /** Its number in the version shown; null for a line that is gone. */
  n: number | null;
}
const WORD = { added: "新增", changed: "已修改", same: "" };
const TONE = { added: "text-success", changed: "text-warning", same: "text-muted-foreground" };
const TINT = { add: "bg-gain/10", remove: "bg-loss/10", same: "" };
// Below this width the list covers the code while it is open, and starts closed.
const WIDE = 600;

/** Every line of both versions in order, each change where it was made. */
function compare(path: string, before: string | undefined, now: string): File {
  const lines: Line[] = [];
  let n = 1;
  for (const part of diffLines(before ?? now, now))
    for (const text of part.value.replace(/\n$/, "").split("\n"))
      lines.push(
        part.removed
          ? { kind: "remove", text, n: null }
          : { kind: part.added ? "add" : "same", text, n: n++ },
      );
  const count = (kind: Line["kind"]) => lines.filter((l) => l.kind === kind).length;
  return {
    path,
    state: before === undefined ? "added" : before === now ? "same" : "changed",
    lines,
    added: count("add"),
    removed: count("remove"),
  };
}

function Lines({ file }: { file: File }) {
  const ref = useRef<HTMLPreElement>(null);
  const [tokens, setTokens] = useState<Token[][] | null>(null);
  const text = useMemo(() => file.lines.map((l) => l.text).join("\n"), [file]);
  useEffect(() => {
    let on = true;
    void import("./highlight").then(async ({ highlight }) => {
      const t = await highlight(text, file.path);
      if (on) setTokens(t);
    });
    return () => {
      on = false;
    };
  }, [text, file.path]);
  useLayoutEffect(() => {
    const change = ref.current?.querySelector<HTMLElement>("[data-change]");
    const box = ref.current?.parentElement;
    if (change && box) box.scrollTop = Math.max(0, change.offsetTop - 60);
  }, []);
  return (
    <pre
      ref={ref}
      className={cn(
        "relative w-max min-w-full pt-1 pb-6 font-mono text-xs leading-5",
        // Room to bring a change in the last lines to the top as well.
        file.state === "changed" && "pb-[28rem]",
      )}
    >
      {file.lines.map((l, i) => (
        <div
          // A file's lines never move: the index is the line's place.
          key={i}
          data-change={l.kind === "same" ? undefined : ""}
          className={cn("flex", TINT[l.kind])}
        >
          {/* Stays as the line is moved sideways, so the words go under it: the ground first, and what
              the line is coloured with over that. */}
          <span className="sticky left-0 z-1 shrink-0 bg-card select-none">
            <span className={cn("flex h-full", TINT[l.kind])}>
              <span className="w-12 shrink-0 pr-3 text-right text-muted-foreground/60 tabular-nums">
                {l.n}
              </span>
              {file.state === "changed" && (
                <span
                  aria-hidden
                  className={cn("w-4 shrink-0", l.kind === "add" ? "text-gain" : "text-loss")}
                >
                  {l.kind === "add" ? "+" : l.kind === "remove" ? "−" : ""}
                </span>
              )}
            </span>
          </span>
          <code className="pr-6 whitespace-pre">
            {tokens?.[i]?.map((t, k) => (
              <span key={k} style={t.style as CSSProperties}>
                {t.text}
              </span>
            )) ??
              (l.text || "\n")}
          </code>
        </div>
      ))}
    </pre>
  );
}

/** A light editor to read a version in: its files beside the open one, changes in place. */
export function Code(p: { files: Files; before: Files | null }) {
  const files = useMemo(
    () =>
      Object.keys(p.files)
        .map((f) => compare(f, p.before ? (p.before[f] ?? undefined) : p.files[f], p.files[f]!))
        .sort(
          (a, b) =>
            Number(a.state === "same") - Number(b.state === "same") ||
            Number(b.path.endsWith(".ts")) - Number(a.path.endsWith(".ts")),
        ),
    [p.files, p.before],
  );
  const ref = useRef<HTMLDivElement>(null);
  const [path, setPath] = useState("");
  const [wide, setWide] = useState(true);
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? wide;
  useLayoutEffect(() => {
    let was: boolean | null = null;
    // Across that width the list follows the new size again, whatever was chosen before.
    const measure = () => {
      const is = ref.current!.getBoundingClientRect().width >= WIDE;
      if (was !== null && was !== is) setChosen(null);
      was = is;
      setWide(is);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(ref.current!);
    return () => watch.disconnect();
  }, []);
  const changed = files.filter((f) => f.state !== "same").length;
  const file = files.find((f) => f.path === path) ?? files[0]!;
  return (
    <div
      ref={ref}
      className="relative flex h-[35rem] max-h-[75svh] overflow-hidden rounded-[1.375rem] bg-card"
    >
      {open && (
        <nav
          aria-label="文件"
          className={cn(
            "flex w-44 shrink-0 flex-col gap-0.5 overflow-auto p-2",
            !wide && "absolute inset-x-0 top-11 bottom-0 z-10 w-auto bg-card",
          )}
        >
          {files.map((f) => (
            <button
              key={f.path}
              type="button"
              aria-current={f === file ? "true" : undefined}
              onClick={() => {
                setPath(f.path);
                if (!wide) setChosen(false);
              }}
              className="flex h-9 shrink-0 items-center gap-2 rounded-full px-3 text-left text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring aria-current:bg-accent"
            >
              <FileText className={cn("size-4 shrink-0", TONE[f.state])} />
              <span className="truncate font-mono">{f.path}</span>
            </button>
          ))}
        </nav>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-2 px-2 text-xs">
          <button
            type="button"
            aria-label={open ? "收起目录" : "展开目录"}
            aria-expanded={open}
            onClick={() => setChosen(!open)}
            className={cn(
              "flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[0.8125rem] font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4",
              wide && "w-8 justify-center px-0",
            )}
          >
            <PanelLeft />
            {/* On a phone the list is closed, and that more than this file changed must show. */}
            {!wide && (changed > 1 ? `改了 ${changed} 个文件` : `${files.length} 个文件`)}
          </button>
          <span className="truncate font-mono">{file.path}</span>
          <span className={cn("shrink-0", TONE[file.state])}>{WORD[file.state]}</span>
          {file.state === "changed" && (
            <span className="ml-auto flex shrink-0 gap-2 pr-2 font-mono tabular-nums">
              <span className="text-gain">+{file.added}</span>
              <span className="text-loss">−{file.removed}</span>
            </span>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-auto" tabIndex={0} role="region" aria-label="代码">
          <Lines key={file.path} file={file} />
        </div>
      </div>
    </div>
  );
}
