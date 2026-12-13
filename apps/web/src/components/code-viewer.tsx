import { AgentCodeLine, useAgentCodeTokens } from "@sunshine/ui/components/agents/agent-code";
import { FileTree, FileTreeFile, FileTreeFolder } from "@sunshine/ui/components/motion/file-tree";
import { Button } from "@sunshine/ui/components/motion/button";
import { FileText, PanelLeft } from "@sunshine/ui/icons";
import { cn } from "@sunshine/ui/lib/utils";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type FileDiff, type FullLine, fullDiff } from "@/lib/code-diff";

// beUI highlights these and shows the rest as plain text (Python and YAML among them).
const LANGUAGE = { json: "json", ts: "typescript", tsx: "tsx", sh: "bash" } as const;

function languageOf(path: string) {
  const ext = path.slice(path.lastIndexOf(".") + 1) as keyof typeof LANGUAGE;
  return LANGUAGE[ext] ?? "text";
}

// Below this width the tree covers the code while open, and starts closed: like an editor's
// side bar on a narrow window (VS Code, GitHub's file tree in a pull request).
const WIDE = 720;
const HEIGHT = 560;

const STATE_WORD: Record<FileDiff["state"], string> = {
  added: "新增",
  removed: "已删除",
  changed: "已修改",
  same: "",
};
const STATE_TONE: Record<FileDiff["state"], string> = {
  added: "text-success",
  removed: "text-destructive",
  changed: "text-warning",
  same: "",
};

interface Folder {
  name: string;
  path: string;
  folders: Map<string, Folder>;
  files: FileDiff[];
}

function treeOf(files: FileDiff[]): Folder {
  const root: Folder = { name: "", path: "", folders: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let at = root;
    for (const part of parts.slice(0, -1)) {
      const path = at.path === "" ? part : `${at.path}/${part}`;
      let next = at.folders.get(part);
      if (!next) {
        next = { name: part, path, folders: new Map(), files: [] };
        at.folders.set(part, next);
      }
      at = next;
    }
    at.files.push(f);
  }
  return root;
}

function folderIds(f: Folder): string[] {
  return [...f.folders.values()].flatMap((c) => [`dir:${c.path}`, ...folderIds(c)]);
}

// The tree reads its rows from its direct children, so the rows are built by a function, not a
// component of their own.
function branch(folder: Folder, first: string): ReactNode {
  const files = [...folder.files].sort((a, b) =>
    a.path === first ? -1 : b.path === first ? 1 : a.path.localeCompare(b.path),
  );
  return (
    <>
      {files.map((f) => (
        <FileTreeFile
          key={f.path}
          value={f.path}
          name={f.path.slice(f.path.lastIndexOf("/") + 1)}
          className={f.state === "removed" ? "line-through" : undefined}
          icon={<FileText className={cn("size-4", STATE_TONE[f.state])} />}
        />
      ))}
      {[...folder.folders.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => (
          <FileTreeFolder key={c.path} value={`dir:${c.path}`} name={c.name}>
            {branch(c, first)}
          </FileTreeFolder>
        ))}
    </>
  );
}

/** The selected file: in full, each changed line where it changed. */
function Lines(props: { file: FileDiff }) {
  const f = props.file;
  const rows: FullLine[] = useMemo(() => {
    if (f.state === "changed" && f.before !== null) return fullDiff(f.before, f.text);
    const kind = f.state === "added" ? "add" : f.state === "removed" ? "remove" : "same";
    return f.text
      .replace(/\n$/, "")
      .split("\n")
      .map((text, i) => ({
        kind,
        text,
        old: kind === "add" ? null : i + 1,
        now: kind === "remove" ? null : i + 1,
      }));
  }, [f]);
  const tokens = useAgentCodeTokens(rows.map((r) => r.text).join("\n"), languageOf(f.path));
  const marks = f.state === "changed";
  const ref = useRef<HTMLPreElement>(null);
  // A changed file opens at its first change, a few lines above it, as GitHub's diff does.
  useLayoutEffect(() => {
    const pre = ref.current;
    const scroller = pre?.parentElement;
    const change = pre?.querySelector<HTMLElement>("[data-change]");
    if (scroller && change) scroller.scrollTop = Math.max(0, change.offsetTop - 60);
  }, []);
  return (
    <pre
      ref={ref}
      className="relative m-0 pt-3 pb-6 font-mono text-xs leading-5 text-foreground/85"
    >
      <code className="grid min-w-max">
        {rows.map((r, i) => (
          <span
            // Rows never reorder for one file: the index is the row's place.
            key={i}
            data-change={marks && r.kind !== "same" ? "" : undefined}
            className={cn(
              "grid pr-6",
              marks ? "grid-cols-[3rem_1.25rem_1fr]" : "grid-cols-[3rem_1fr]",
              r.kind === "add" && marks && "bg-success/10 shadow-[inset_2px_0_0_var(--success)]",
              r.kind === "remove" &&
                marks &&
                "bg-destructive/10 shadow-[inset_2px_0_0_var(--destructive)]",
            )}
          >
            <span className="select-none pr-3 text-right tabular-nums text-muted-foreground/40">
              {r.now ?? ""}
            </span>
            {marks && (
              <span
                aria-hidden
                className={cn(
                  "select-none",
                  r.kind === "add" && "text-success",
                  r.kind === "remove" && "text-destructive",
                )}
              >
                {r.kind === "add" ? "+" : r.kind === "remove" ? "−" : ""}
              </span>
            )}
            <AgentCodeLine code={r.text} tokens={tokens?.[i]} className="whitespace-pre" />
          </span>
        ))}
      </code>
    </pre>
  );
}

/**
 * A light editor for a strategy's code: its folders and files beside the selected file, in one
 * block. The side bar opens and closes from the header; it starts open when the block is wide.
 */
export function CodeViewer(props: { files: FileDiff[]; first: string; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(props.first);
  const [wide, setWide] = useState(true);
  // Null until the human toggles it: until then it follows the block's width.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? wide;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Crossing the width line drops the human's toggle: the side bar then follows the new width.
    const measure = () => {
      const next = el.getBoundingClientRect().width >= WIDE;
      setWide((was) => {
        if (was !== next) setChosen(null);
        return next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const tree = useMemo(() => treeOf(props.files), [props.files]);
  const file = props.files.find((f) => f.path === selected) ?? props.files[0];
  if (!file) return null;

  const pick = (value: string) => {
    if (value.startsWith("dir:")) return;
    setSelected(value);
    if (!wide) setChosen(false);
  };

  return (
    <div
      ref={ref}
      className="relative flex min-h-80 overflow-hidden rounded-3xl bg-muted/80"
      style={{ maxHeight: HEIGHT }}
    >
      {open && (
        <nav
          aria-label={props.label}
          className={cn(
            "w-48 shrink-0 overflow-auto border-r border-border p-1.5",
            !wide && "absolute inset-x-0 top-12 bottom-0 z-10 w-auto bg-muted",
          )}
        >
          <FileTree
            value={file.path}
            onValueChange={pick}
            defaultExpandedIds={folderIds(tree)}
            // A bundle without folders has no arrows to line up, so their empty column goes.
            classNames={
              tree.folders.size === 0 ? { item: "pl-2! [&>span:first-child]:hidden" } : undefined
            }
            ariaLabel={props.label}
          >
            {branch(tree, props.first)}
          </FileTree>
        </nav>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-2">
          <Button
            variant="ghost"
            size="icon"
            aria-label={open ? "收起目录" : "展开目录"}
            aria-expanded={open}
            onClick={() => setChosen(!open)}
          >
            <PanelLeft />
          </Button>
          <span className="min-w-0 truncate font-mono text-xs">{file.path}</span>
          {file.state !== "same" && (
            <span className={cn("text-xs", STATE_TONE[file.state])}>{STATE_WORD[file.state]}</span>
          )}
          {file.state === "changed" && (
            <span className="ml-auto pr-2 font-mono text-xs tabular-nums">
              {file.added > 0 && <span className="text-success">+{file.added}</span>}
              {file.added > 0 && file.removed > 0 && " "}
              {file.removed > 0 && <span className="text-destructive">−{file.removed}</span>}
            </span>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <Lines key={file.path} file={file} />
        </div>
      </div>
    </div>
  );
}
