import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@sunshine/ui/components/motion/breadcrumb";
import { Link, type LinkProps } from "@tanstack/react-router";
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
 * A detail page's head: the way back, then the title with its state beside it. The page's
 * primary action is at its end, in `ActionBar`, after everything it acts on.
 */
export function DetailHead(props: {
  /** The list it belongs to, and what this page is called in the breadcrumb. */
  back: { to: LinkProps["to"]; search?: LinkProps["search"]; label: string; here?: string };
  title: ReactNode;
  badge?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4">
      <Breadcrumb>
        <BreadcrumbList className="-ml-3">
          <BreadcrumbItem key="list">
            <BreadcrumbLink
              render={(p) => <Link {...p} to={props.back.to} search={props.back.search} />}
            >
              {props.back.label}
            </BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbItem key="here" className="min-w-0">
            <BreadcrumbSeparator />
            <BreadcrumbPage className="truncate">
              {props.back.here ?? (typeof props.title === "string" ? props.title : "")}
            </BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="min-w-0 text-lg font-semibold break-words">{props.title}</h1>
          {props.badge}
        </div>
        {props.action !== undefined && <div className="shrink-0">{props.action}</div>}
      </div>
    </div>
  );
}

/** A detail page's last row: why it cannot act, or the action itself on the right. */
export function ActionBar(props: { children: ReactNode; error?: string | null }) {
  return (
    <section className="flex flex-col gap-4 border-t border-border pt-10">
      <div className="flex flex-wrap items-center justify-end gap-4">{props.children}</div>
      {props.error && <p className="text-sm text-destructive">{props.error}</p>}
    </section>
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

/** What a list says when it has nothing in it. */
export function Empty(props: { children: ReactNode }) {
  return <p className="py-12 text-center text-sm text-muted-foreground">{props.children}</p>;
}
