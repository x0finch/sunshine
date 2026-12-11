import type { ReactNode } from "react";

/**
 * Label and value pairs. The label column has one width on every page, so the values of all
 * sections start on the same line; on a phone it is two fifths of the width. `narrow` is for a
 * dialog or a side panel.
 */
export function Rows(props: { children: ReactNode; narrow?: boolean }) {
  // In a dialog or a side panel the column is narrower: the values need the room.
  const cols = props.narrow
    ? "grid-cols-[auto_minmax(0,1fr)]"
    : "grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:grid-cols-[10rem_minmax(0,1fr)]";
  return <dl className={`grid gap-x-6 gap-y-3 text-sm ${cols}`}>{props.children}</dl>;
}

export function Row(props: { label: ReactNode; mono?: boolean; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className={props.mono ? "font-mono break-all" : "break-words"}>{props.children}</dd>
    </>
  );
}

/**
 * A page title (`h1`) or a section heading (`h2`): one size for both (DESIGN.md section 3),
 * with an optional state word on the right.
 */
export function Title(props: { as?: "h1" | "h2"; state?: ReactNode; children: ReactNode }) {
  const Tag = props.as ?? "h2";
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
      <Tag className="text-lg font-semibold break-words">{props.children}</Tag>
      {props.state !== undefined && (
        <span className="text-sm text-muted-foreground">{props.state}</span>
      )}
    </div>
  );
}

/** The name of one thing among several on the left and its state word on the right. */
export function Heading(props: { children: ReactNode; state?: ReactNode; mono?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
      <h3 className={`text-base font-medium ${props.mono ? "font-mono" : ""}`}>{props.children}</h3>
      {props.state !== undefined && (
        <span className="text-sm text-muted-foreground">{props.state}</span>
      )}
    </div>
  );
}

/**
 * One thing in a list: its name, its state word, its rows. `actions` are its secondary
 * actions (DESIGN.md section 4): beside the name, out of view until the pointer is over the
 * entry or the keyboard focus is inside it. A touch screen has neither, so there they stay in
 * view, under the rows.
 */
export function Entry(props: {
  name: string;
  state: string;
  actions?: ReactNode;
  /** One of its actions is under way: they stay in view until it ends. */
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <li className="group grid grid-cols-1 items-center gap-x-6 gap-y-4 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
      {/* One wrapping line on a phone; separate cells beside the actions on a wider screen. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 sm:contents">
        <h3 className="text-base font-medium break-words sm:flex sm:min-h-10 sm:items-center">
          {props.name}
        </h3>
        <span className="text-sm text-muted-foreground sm:col-start-3">{props.state}</span>
      </div>
      <div className="col-span-full flex flex-col gap-4">{props.children}</div>
      {props.actions !== undefined && (
        <div
          className={`col-span-full flex flex-wrap gap-4 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 sm:col-span-1 sm:col-start-2 sm:row-start-1 [@media(hover:none)]:opacity-100 ${props.busy ? "opacity-100" : "opacity-0"}`}
        >
          {props.actions}
        </div>
      )}
    </li>
  );
}
