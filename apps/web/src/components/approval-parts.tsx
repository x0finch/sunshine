// The pieces the approval pages share, laid out after Linear's issue page: a breadcrumb, a
// title, property rows, an activity list and a bar of actions at the bottom.
import { Avatar, AvatarBadge, AvatarFallback } from "@sunshine/ui/components/avatar";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@sunshine/ui/components/motion/breadcrumb";
import { cn } from "@sunshine/ui/lib/utils";
import { BarChart3 } from "@sunshine/ui/icons";
import { Link, type LinkProps } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ago } from "@/lib/ago";
import type { Activity, Actor, Tone } from "@/lib/story";

/** One step of the way back: a link, or the page itself when it has no `to`. */
export interface Crumb {
  label: string;
  to?: LinkProps["to"];
  params?: LinkProps["params"];
  search?: LinkProps["search"];
}

/** The way back, `审批 › name › v3`; the last step is the page itself. */
export function Crumbs(props: { items: Crumb[] }) {
  return (
    <Breadcrumb>
      <BreadcrumbList className="-ml-3" maxItems={4}>
        {props.items.map((c, i) => (
          <BreadcrumbItem key={`${i}:${c.label}`} className="min-w-0">
            {i > 0 && <BreadcrumbSeparator />}
            {c.to === undefined && i === props.items.length - 1 ? (
              <BreadcrumbPage className="truncate">{c.label}</BreadcrumbPage>
            ) : c.to === undefined ? (
              <span className="inline-flex min-h-8 min-w-0 items-center truncate px-3 font-medium text-muted-foreground">
                {c.label}
              </span>
            ) : (
              <BreadcrumbLink
                className="truncate"
                render={(p) => <Link {...p} to={c.to} params={c.params} search={c.search} />}
              >
                {c.label}
              </BreadcrumbLink>
            )}
          </BreadcrumbItem>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

/** A thing's properties: a short label column, as Linear's issue page has on its side. */
export function Props(props: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[4rem_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
      {props.children}
    </dl>
  );
}

export function Prop(props: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="py-1.5 text-muted-foreground">{props.label}</dt>
      <dd className="flex min-w-0 items-center gap-2 py-1.5 break-words">{props.children}</dd>
    </>
  );
}

/** A state's mark: a ring while something is to happen, filled once it has. */
export function Mark(props: { tone: Tone; className?: string }) {
  const ring = props.tone === "waiting" || props.tone === "moving";
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-3.5 shrink-0 rounded-full",
        ring ? "border-2" : "",
        props.tone === "waiting" && "border-warning",
        props.tone === "moving" && "border-success",
        props.tone === "done" && "bg-success",
        props.tone === "closed" && "bg-muted-foreground/60",
        props.className,
      )}
    />
  );
}

/** The first letter of a name, for its avatar. */
export const initial = (name: string) => name.match(/\p{L}/u)?.[0] ?? name.slice(0, 1);

const ACTOR_LETTER: Partial<Record<Actor, string>> = {
  human: "你",
  signer: "签",
  engine: "引",
  venue: "O",
};

/** Who did something, as a small avatar. */
export function Who(props: {
  actor: Actor;
  name: string;
  size?: "sm" | "default" | "lg";
  badge?: ReactNode;
  className?: string;
}) {
  const letter = ACTOR_LETTER[props.actor] ?? initial(props.name);
  return (
    <Avatar size={props.size ?? "sm"} className={cn("overflow-visible", props.className)}>
      <AvatarFallback
        className={cn(
          props.size === "sm" || props.size === undefined ? "text-xs" : "text-sm font-medium",
          props.actor === "human" && "bg-foreground text-background",
        )}
      >
        {/* A name's first letter can be a digit's neighbour ("30 日均线…" gives 日), so a strategy shows a mark of its own. */}
        {props.actor === "strategy" ? <BarChart3 aria-hidden className="size-4" /> : letter}
      </AvatarFallback>
      {props.badge !== undefined && (
        <AvatarBadge className="-right-1 -bottom-1 size-5 bg-background text-muted-foreground [&_span]:size-4">
          {props.badge}
        </AvatarBadge>
      )}
    </Avatar>
  );
}

/** What happened to it, oldest first: who, what and how long ago. */
export function ActivityList(props: { items: Activity[]; now: number }) {
  return (
    <ol aria-label="经过" className="flex flex-col">
      {props.items.map((a, i) => (
        <li key={`${i}:${a.what}`} className="flex gap-3 text-sm">
          <span className="flex w-6 shrink-0 flex-col items-center">
            <Who actor={a.actor} name={a.who} className="size-6" />
            {i < props.items.length - 1 && <span className="my-1 min-h-3 w-px flex-1 bg-border" />}
          </span>
          <p className="min-w-0 flex-1 pt-0.5 pb-4 leading-5">
            <span className="font-medium">{a.who}</span>
            <span className="ml-1.5 text-muted-foreground">{a.what}</span>
            {a.at !== null && (
              <span suppressHydrationWarning className="ml-2 text-xs text-muted-foreground/70">
                {ago(a.at, props.now)}
              </span>
            )}
          </p>
        </li>
      ))}
    </ol>
  );
}

/**
 * The page's actions at its bottom, kept in view: on a phone fixed above the navigation bar, as
 * the review screens of #72 keep the approval under the thumb; on a wide screen at the end of
 * the page, held at the bottom while the page scrolls.
 */
export function Actions(props: { children: ReactNode }) {
  return (
    <>
      <div aria-hidden className="h-24 md:hidden" />
      <section className="fixed inset-x-0 bottom-0 z-20 flex flex-col gap-3 border-t border-border bg-background px-5 pt-4 pb-[calc(6.5rem+env(safe-area-inset-bottom))] md:sticky md:-mx-12 md:px-12 md:pb-6">
        {props.children}
      </section>
    </>
  );
}

/** A line of the bottom bar: what happened, then one way on. */
export function BarLine(props: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-4">
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">{props.children}</p>
      {props.action}
    </div>
  );
}
