import { cn } from "@sunshine/ui/lib/utils";
import type { CSSProperties, ReactNode } from "react";

/**
 * Rows of a list as a table without lines: a quiet column header, then rows on a rounded hover
 * surface. On a wide screen the cells sit in the columns `cols`; on a phone a row is two lines,
 * and each cell says where it goes there with the `PHONE` classes.
 */
export function Table(props: {
  label: string;
  cols: string;
  /** Column names; none for a table whose cells name themselves. */
  head?: string[];
  /** Grid columns of a row on a phone. */
  phoneCols?: string;
  children: ReactNode;
}) {
  const style = {
    "--cols": props.cols,
    "--phone-cols": props.phoneCols ?? "minmax(0,1fr) auto",
  } as CSSProperties;
  return (
    <div
      role="table"
      aria-label={props.label}
      style={style}
      className="-mx-3 flex flex-col lg:-mx-4"
    >
      {props.head !== undefined && (
        <div role="rowgroup" className="max-lg:hidden">
          <div
            role="row"
            className="grid items-center gap-6 px-4 pb-3 text-xs text-muted-foreground [grid-template-columns:var(--cols)]"
          >
            {props.head.map((h, i) => (
              <span key={i} role="columnheader" className="truncate">
                {h === "" ? <span className="sr-only">操作</span> : h}
              </span>
            ))}
          </div>
        </div>
      )}
      <div role="rowgroup" className="flex flex-col">
        {props.children}
      </div>
    </div>
  );
}

export function Tr(props: { children: ReactNode; className?: string }) {
  return (
    <div
      role="row"
      className={cn(
        "relative grid min-h-14 items-center gap-x-3 gap-y-1 rounded-2xl px-3 py-3 text-sm transition-colors [grid-template-columns:var(--phone-cols)] hover:bg-muted/60 has-[[data-row-open]:focus-visible]:bg-muted/60 lg:gap-x-6 lg:px-4 lg:[grid-template-columns:var(--cols)]",
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}

export function Td(props: { children?: ReactNode; className?: string }) {
  return (
    <div role="cell" className={cn("flex min-w-0 items-center", props.className)}>
      {props.children}
    </div>
  );
}

/**
 * A row's name as the button that opens it. It covers the whole row, so a press anywhere on
 * the row opens it; controls in the row sit above it (`ABOVE`).
 */
export function RowOpen(props: { children: ReactNode; onOpen: () => void; mono?: boolean }) {
  return (
    <button
      type="button"
      data-row-open=""
      onClick={props.onOpen}
      className={cn(
        "block max-w-full truncate text-left font-medium outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:outline-2 focus-visible:after:outline-ring max-lg:text-base",
        props.mono && "font-mono",
      )}
    >
      {props.children}
    </button>
  );
}

/** Where a cell goes in a phone's two-line row. */
export const PHONE = {
  /** The first line, on the left. */
  title: "max-lg:col-start-1 max-lg:row-start-1",
  /** The second line, under the title. */
  meta: "max-lg:col-start-1 max-lg:row-start-2",
  /** On the right, across both lines. */
  side: "max-lg:col-start-2 max-lg:row-span-2 max-lg:row-start-1 max-lg:justify-self-end",
  /** After `side`, across both lines. */
  end: "max-lg:col-start-3 max-lg:row-span-2 max-lg:row-start-1 max-lg:justify-self-end",
  hidden: "max-lg:hidden",
  /** Only in a phone's row. */
  only: "lg:hidden",
};

/** A control in a row that `RowOpen` covers: above it, so it takes its own presses. */
export const ABOVE = "relative z-10";

/** A secondary line in a cell. */
export function Muted(props: { children: ReactNode; mono?: boolean; className?: string }) {
  return (
    <span
      className={cn("truncate text-muted-foreground", props.mono && "font-mono", props.className)}
    >
      {props.children}
    </span>
  );
}
