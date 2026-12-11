import { SharedLayoutBg } from "@sunshine/ui/components/motion/shared-layout-bg";
import { cn } from "@sunshine/ui/lib/utils";
import type { CSSProperties, FocusEvent, MouseEvent, ReactNode } from "react";

/**
 * Rows of a list as a table without lines: a quiet column header, then rows under beUI's shared
 * layout background, one surface that moves to the row under the pointer or the keyboard focus.
 * On a wide screen the cells sit in the columns `cols`; on a phone a row is two lines, and each
 * cell says where it goes there with the `PHONE` classes. A table too wide for a laptop beside
 * the sidebar names the columns it shows there in `midCols` and leaves out the columns in
 * `wideOnly`, whose cells carry `PHONE.wide`.
 */
export function Table(props: {
  label: string;
  cols: string;
  /** Column names; none for a table whose cells name themselves. */
  head?: ReactNode[];
  /** Grid columns of a row on a phone. */
  phoneCols?: string;
  /** Grid columns from `lg` to below `xl`; `cols` when not given. */
  midCols?: string;
  /** Indexes into `head` of the columns shown only from `xl`. */
  wideOnly?: number[];
  /** Narrower gaps between columns, for a table of many beside a rail; its rows use `TIGHT`. */
  tight?: boolean;
  children: ReactNode;
}) {
  const style = {
    "--cols": props.cols,
    "--mid-cols": props.midCols ?? props.cols,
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
            className={cn(
              "grid items-center px-4 pb-3 text-xs text-muted-foreground [grid-template-columns:var(--mid-cols)] xl:[grid-template-columns:var(--cols)]",
              props.tight ? "gap-3" : "gap-6",
            )}
          >
            {props.head.map((h, i) => (
              <span
                key={i}
                role="columnheader"
                className={cn("truncate", props.wideOnly?.includes(i) && "max-xl:hidden")}
              >
                {h === "" ? <span className="sr-only">操作</span> : h}
              </span>
            ))}
          </div>
        </div>
      )}
      <SharedLayoutBg role="rowgroup" inset={0}>
        {props.children}
      </SharedLayoutBg>
    </div>
  );
}

/**
 * One row. The shared background puts its surface and then one element holding the row's
 * content into the row; that element is the grid of cells.
 */
export function Tr(props: {
  children: ReactNode;
  className?: string;
  onMouseEnter?: (event: MouseEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
}) {
  return (
    <div
      role="row"
      onMouseEnter={props.onMouseEnter}
      onFocus={props.onFocus}
      className={cn(
        "min-h-14 px-3 py-3 text-sm lg:px-4",
        "[&>:last-child]:grid [&>:last-child]:min-h-8 [&>:last-child]:items-center [&>:last-child]:gap-x-3 [&>:last-child]:gap-y-1 [&>:last-child]:[grid-template-columns:var(--phone-cols)]",
        "lg:[&>:last-child]:gap-x-6 lg:[&>:last-child]:[grid-template-columns:var(--mid-cols)] xl:[&>:last-child]:[grid-template-columns:var(--cols)]",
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
        "block max-w-full truncate text-left font-medium outline-none after:absolute after:-inset-x-3 after:-inset-y-3 after:rounded-2xl focus-visible:after:outline-2 focus-visible:after:outline-ring max-lg:text-base lg:after:-inset-x-4",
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
  /** Only from `xl`: a column a `Table` names in `wideOnly`. */
  wide: "max-xl:hidden",
  /** Only in a phone's row. */
  only: "lg:hidden",
};

/** A row of a `tight` table. */
export const TIGHT = "lg:[&>:last-child]:gap-x-3";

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
