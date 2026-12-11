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
