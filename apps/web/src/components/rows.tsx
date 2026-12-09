import type { ReactNode } from "react";

/**
 * Label and value pairs. The label column has one width on every page, so the values of all
 * sections start on the same line; on a phone it is two fifths of the width.
 */
export function Rows(props: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[2fr_3fr] gap-x-6 gap-y-3 text-sm sm:grid-cols-[14rem_minmax(0,1fr)] sm:gap-x-8">
      {props.children}
    </dl>
  );
}

export function Row(props: { label: ReactNode; mono?: boolean; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className={props.mono ? "font-mono break-all" : "break-words"}>{props.children}</dd>
    </>
  );
}

/** A name on the left and its state word on the right. */
export function Heading(props: { children: ReactNode; state?: ReactNode; mono?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
      <h2 className={`text-base font-medium ${props.mono ? "font-mono" : ""}`}>{props.children}</h2>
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
  children: ReactNode;
}) {
  return (
    <li className="group grid grid-cols-1 items-center gap-x-6 gap-y-4 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
      {/* One wrapping line on a phone; separate cells beside the actions on a wider screen. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 sm:contents">
        <h2 className="text-base font-medium break-words sm:flex sm:min-h-10 sm:items-center">
          {props.name}
        </h2>
        <span className="text-sm text-muted-foreground sm:col-start-3">{props.state}</span>
      </div>
      <div className="col-span-full flex flex-col gap-4">{props.children}</div>
      {props.actions !== undefined && (
        <div className="col-span-full flex flex-wrap gap-4 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 sm:col-span-1 sm:col-start-2 sm:row-start-1 [@media(hover:none)]:opacity-100">
          {props.actions}
        </div>
      )}
    </li>
  );
}
