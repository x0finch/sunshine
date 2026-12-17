import type { ReactNode } from "react";

/** A list page's head: its title on the left, its one primary action on the right. */
export function PageHead(props: { title: string; action?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex min-h-10 items-center justify-between gap-6">
        <h1 className="truncate text-lg font-semibold">{props.title}</h1>
        {props.action !== undefined && <div className="shrink-0">{props.action}</div>}
      </div>
      {props.children}
    </div>
  );
}

/**
 * A top-level section of a long page, set off by the one hairline DESIGN.md allows; `aside` is a
 * small note at the title's right, such as how old what it shows is.
 */
export function Section(props: { title: string; aside?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-6 border-t border-border pt-10">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="text-base font-medium">{props.title}</h2>
        {props.aside !== undefined && (
          <span suppressHydrationWarning className="text-xs text-muted-foreground">
            {props.aside}
          </span>
        )}
      </div>
      {props.children}
    </section>
  );
}

export function Empty(props: { children: ReactNode }) {
  return <p className="py-12 text-center text-sm text-muted-foreground">{props.children}</p>;
}
