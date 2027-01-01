// What every page is made of: a title over the page, a bar over the page, and the page running to
// every edge beneath them.
import { cn } from "@sunshine/kit/utils";
import type { Board } from "@sunshine/shared/views";
import { MenuRadioItem } from "@ui-sdk/react/menu";
import { Link, useRouter } from "@tanstack/react-router";
import { Check, ChevronLeft, Ellipsis, Fingerprint, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { GlassButton } from "@/glass/glass-button";
import { GlassTabs } from "@/glass/glass-tabs";
import {
  GlassMenu,
  GlassMenuContent,
  GlassMenuItem,
  GlassMenuRadioGroup,
  GlassMenuTrigger,
} from "@/glass/glass-menu";
import { goBack, moves } from "@/moves";
import { ago } from "@/words";
import { Button } from "./controls";
import { GrayRows } from "./opening";

/** Back to the page one came from. The address is the one above, for when there was none. */
function Back({ to }: { to: string }) {
  const router = useRouter();
  return (
    <GlassButton asChild className="size-11! px-0! [&_svg]:size-6!">
      <Link
        to={to}
        aria-label="返回"
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
          e.preventDefault();
          goBack(router, to);
        }}
      >
        <ChevronLeft className="-ml-0.5" />
      </Link>
    </GlassButton>
  );
}

/** What is done rarely, grown out of its own button and lying where the button was. A second tap
 * lands on an item then, so none of them does anything before it has asked. */
export function More(p: {
  label?: string;
  icon?: LucideIcon;
  small?: boolean;
  /** It differs from what it is at first, such as a filter that is on. */
  on?: boolean;
  children: ReactNode;
}) {
  const Icon = p.icon ?? Ellipsis;
  return (
    <GlassMenu tempo="quick">
      <GlassMenuTrigger
        aria-label={p.label ?? "更多"}
        className={cn(
          "px-0!",
          p.small ? "size-9! [&_svg]:size-4!" : "size-11! [&_svg]:size-5!",
          p.on && "text-new! data-[glass-tone=dark]:text-new! data-[glass-tone=light]:text-new!",
        )}
      >
        <Icon />
      </GlassMenuTrigger>
      <GlassMenuContent
        // A press in here is never the start of pulling down the sheet around it.
        data-base-ui-swipe-ignore=""
        align="end"
        side="bottom"
        sideOffset={p.small ? -36 : -44}
        className="min-w-48 rounded-3xl! p-2!"
      >
        {p.children}
      </GlassMenuContent>
    </GlassMenu>
  );
}
export function Item(p: {
  icon?: LucideIcon;
  onSelect: () => void;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <GlassMenuItem
      onSelect={p.onSelect}
      className={cn(
        "h-11! gap-3.5! rounded-full! px-3.5! text-[0.9375rem]! font-normal! [&_svg]:size-[1.1875rem]!",
        p.danger && "text-loss!",
      )}
    >
      {p.icon && <p.icon strokeWidth={1.9} />}
      {p.children}
    </GlassMenuItem>
  );
}
/** The one of several, ticked, among the others. */
export const Choices = <T extends string>(p: {
  value: T;
  items: readonly (readonly [value: T, text: string])[];
  set: (value: T) => void;
}) => (
  <GlassMenuRadioGroup
    value={p.value}
    onValueChange={(v: string) => p.set(v as T)}
    // The words scroll and not the menu, whose glass would go with them.
    className="max-h-[min(22rem,60svh)] overflow-y-auto overscroll-contain rounded-2xl"
  >
    {p.items.map(([v, t]) => (
      <MenuRadioItem
        key={v}
        value={v}
        closeOnSelect
        data-glass-item=""
        className="flex min-h-11 shrink-0 cursor-pointer items-center gap-3 rounded-[1.375rem] px-3.5 py-2 text-[0.9375rem] leading-snug outline-none select-none data-[highlighted]:bg-current/10"
      >
        <Check className={cn("size-[1.0625rem] shrink-0", v !== p.value && "invisible")} />
        <span className="min-w-0 wrap-anywhere">{t}</span>
      </MenuRadioItem>
    ))}
  </GlassMenuRadioGroup>
);

const column = "mx-auto w-full md:max-w-2xl";
const over = "fixed inset-x-0";
/** A page that slides in is whole as it comes; else its words follow its title. */
const useComes = () =>
  useState(() => (moves.state === "forward" || moves.state === "back" ? "" : "comes"))[0];

function Top({ children }: { children: ReactNode }) {
  return (
    <>
      <div aria-hidden className="veil-top" />
      <header className={cn(over, "pointer-events-none top-0 z-20")}>
        <div
          className={cn(
            column,
            "mt-(--top) flex h-11 items-center gap-3 pr-4 *:pointer-events-auto",
          )}
        >
          {children}
        </div>
      </header>
    </>
  );
}

/** One of the places the bar leads to. */
export function Page(p: {
  title: string;
  more?: ReactNode;
  tabs?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className={cn(column, useComes(), "pt-[calc(var(--top)+3.375rem)] pb-(--under)")}>
      <Top>
        <h1 className="flex-1 truncate pl-5 text-2xl font-semibold tracking-tight text-title">
          {p.title}
        </h1>
        {p.more && <More>{p.more}</More>}
      </Top>
      {p.tabs}
      {p.children}
    </main>
  );
}
/** A page under another, with only a name. */
export function Sub(p: { title: string; back: string; children: ReactNode }) {
  return (
    <main className={cn(column, useComes(), "pt-[calc(var(--top)+3.625rem)] pb-(--under)")}>
      <Top>
        <span className="ml-4">
          <Back to={p.back} />
        </span>
        <h1 className="flex-1 truncate text-xl font-semibold text-title">{p.title}</h1>
      </Top>
      {p.children}
    </main>
  );
}
/** A thing of its own: number, title, chips, words, what happened. Scrolled away, its title goes
 * up into the bar. */
export function Thing(p: {
  of: TagOf;
  no?: string;
  title: string;
  back: string;
  more?: ReactNode;
  /** In place of `more`: what is done with it opens elsewhere, such as in a sheet. */
  onMore?: () => void;
  /** What is said of the whole page: a line across it under the way back, before its title. */
  above?: ReactNode;
  children: ReactNode;
}) {
  const head = useRef<HTMLDivElement>(null);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const look = () => setGone((head.current?.getBoundingClientRect().bottom ?? 99) < 72);
    addEventListener("scroll", look, { passive: true });
    return () => removeEventListener("scroll", look);
  }, []);
  return (
    <main
      className={cn(
        column,
        useComes(),
        "pt-[calc(var(--top)+3.25rem)] pb-[calc(var(--under)+3rem)]",
      )}
    >
      <Top>
        <span className="ml-4">
          <Back to={p.back} />
        </span>
        <div aria-hidden className="min-w-0 flex-1">
          {gone && (
            <div className="rises">
              <p className="truncate text-xs text-dim">{p.no || TAGS[p.of][0]}</p>
              <p className="truncate text-[0.9375rem] leading-5 font-semibold text-title">
                {p.title}
              </p>
            </div>
          )}
        </div>
        {p.more && <More>{p.more}</More>}
        {p.onMore && (
          <GlassButton
            aria-label="更多"
            aria-haspopup="dialog"
            onClick={p.onMore}
            className="size-11! px-0! [&_svg]:size-5!"
          >
            <Ellipsis />
          </GlassButton>
        )}
      </Top>
      {p.above}
      <div ref={head} className="px-5">
        <p className="text-[0.8125rem] text-dim">
          <Tag of={p.of} />
          {p.no}
        </p>
        <h1 className="mt-1 text-[1.4375rem] leading-[1.28] font-semibold tracking-tight text-balance break-keep wrap-anywhere">
          {p.title}
        </h1>
      </div>
      <div className="later">{p.children}</div>
    </main>
  );
}

/** Where a page has its one thing to do: over the bar, whatever that thing is made of. */
export const ActPlace = (p: { whole?: boolean; children: ReactNode }) => (
  <div className={cn(over, "act pointer-events-none z-20", p.whole ? "states" : "acts")}>
    <div className={cn(column, "pointer-events-auto px-6 md:max-w-sm")}>{p.children}</div>
  </div>
);
/** The one thing to do on a page, over the bar. The fingerprint stands on what the passkey signs.
 * What is to be done for the `whole` of it gives way to a page's own. */
export const Act = ({
  icon: Icon = Fingerprint,
  ...p
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  icon?: LucideIcon;
  whole?: boolean;
}) => (
  <ActPlace whole={p.whole}>
    <Button
      size="lg"
      disabled={p.disabled}
      onClick={p.onClick}
      icon={<Icon />}
      iconPosition="start"
      className="w-full"
    >
      {p.children}
    </Button>
  </ActPlace>
);
/** What is wrong with the whole of it, said where a page has its one thing to do; a page that has
 * one keeps its own. */
export function State(p: {
  icon: LucideIcon;
  bad?: boolean;
  children: ReactNode;
  onClick?: () => void;
}) {
  const tone = p.bad ? "text-loss!" : "text-warning!";
  const said = (
    <span className="flex items-center gap-2">
      <p.icon />
      {p.children}
    </span>
  );
  return (
    <div role="status" className={cn(over, "act states pointer-events-none z-20")}>
      <div className={cn(column, "pointer-events-auto px-6 md:max-w-sm")}>
        {p.onClick ? (
          <GlassButton size="lg" onClick={p.onClick} className={cn("w-full", tone)}>
            {said}
          </GlassButton>
        ) : (
          <GlassButton
            size="lg"
            asChild
            pull={false}
            className={cn("w-full cursor-default!", tone)}
          >
            <p>{said}</p>
          </GlassButton>
        )}
      </div>
    </div>
  );
}
/** A thing to do that stands beside the bar, level with it. */
export function Beside({ children }: { children: ReactNode }) {
  // The bar is there already when one page gives way to another, so nothing beside it blinks.
  const [at, setAt] = useState<Element | null>(() => document.querySelector("#beside"));
  // oxlint-disable-next-line react/set-state-in-effect
  useEffect(() => setAt(document.querySelector("#beside")), []);
  return at && createPortal(children, at);
}
export const beside = "size-[3.875rem]! px-0! [&_svg]:size-6!";
/** What kind of thing it is, said the same way in every list and on its own page. */
const TAGS = {
  order: ["订单", "text-title"],
  code: ["代码", "text-info"],
  strategy: ["策略", "text-gain"],
  alert: ["提醒", "text-warning"],
  key: ["密钥", "text-muted-foreground"],
  /** A time a strategy set itself while it ran. */
  once: ["临时", "text-info"],
} as const;
export type TagOf = keyof typeof TAGS;
export const Tag = ({ of }: { of: TagOf }) => (
  <span
    className={cn(
      "mr-1.5 inline-block rounded-[0.375rem] bg-current/15 px-1.5 align-[0.125rem] text-[0.6875rem] leading-[1.125rem] font-normal",
      TAGS[of][1],
    )}
  >
    {TAGS[of][0]}
  </span>
);

/** Parts of one list, each as wide as the next, as Apple has its segmented control. */
export function Tabs(p: {
  value: string;
  set: (v: string) => void;
  items: readonly (readonly [string, string])[];
}) {
  return (
    <GlassTabs
      aria-label="分类"
      value={p.value}
      onValueChange={p.set}
      size="lg"
      options={p.items.map(([value, label]) => ({ value, label }))}
      className="mx-4 mb-3 flex! [&>[data-slot=segmented-control-item]]:flex-1"
    />
  );
}

export const Label = (p: { children: ReactNode; right?: ReactNode }) => (
  <div className="flex min-h-11 items-end justify-between gap-3 pt-5 pr-4 pb-1 pl-5">
    <h2 className="text-[0.8125rem] text-dim">{p.children}</h2>
    {p.right}
  </div>
);
export const Chips = ({ children }: { children: ReactNode }) => (
  <div className="mx-3 mt-5 flex flex-wrap gap-2 rounded-[1.375rem] bg-card p-2.5">{children}</div>
);
const chip =
  "inline-flex min-h-[1.625rem] max-w-full items-center gap-1.5 rounded-full bg-secondary px-2.5 text-[0.8125rem] tabular-nums";
export const Chip = (p: {
  children: ReactNode;
  dim?: boolean;
  warn?: boolean;
  to?: string;
  /** It is the state of what the page is about, and changes under the reader. */
  live?: boolean;
}) => {
  const look = cn(chip, p.dim ? "text-dim" : p.warn ? "text-warning" : "text-foreground");
  return p.to ? (
    <Link
      to={p.to}
      className={cn(
        look,
        "relative outline-none after:absolute after:inset-x-0 after:-inset-y-[0.3125rem] focus-visible:ring-2 focus-visible:ring-ring active:bg-accent",
      )}
    >
      {p.children}
    </Link>
  ) : (
    <span role={p.live ? "status" : undefined} className={look}>
      {p.children}
    </span>
  );
};
export const Words = ({ children }: { children: ReactNode }) => (
  <p className="px-5 pt-5 text-base leading-[1.65] wrap-anywhere">{children}</p>
);
/** What must be read exactly is written out, name and value. */
export const Facts = ({ list }: { list: ([string, ReactNode] | false)[] }) => (
  <dl className="flex flex-col gap-2.5 px-5 pt-5 text-[0.9375rem] leading-6">
    {list
      .filter((x) => x !== false)
      .map(([name, value]) => (
        <div key={name} className="flex gap-4">
          <dt className="w-[4.5rem] shrink-0 text-muted-foreground">{name}</dt>
          <dd className="min-w-0 wrap-anywhere tabular-nums">{value}</dd>
        </div>
      ))}
  </dl>
);
/** What happened, under the page's only line. Of each sentence only what counts is bright. */
/** What happened to a thing, the last first: what is new is what is looked for. */
export const Steps = ({ children }: { children: ReactNode }) => (
  <section className="mt-8 border-t pt-5">
    <h2 className="px-5 text-[0.9375rem] text-muted-foreground">动态</h2>
    <ol className="px-5 pt-4">{children}</ol>
  </section>
);
export const Step = (p: {
  who: string;
  did?: string;
  what: string;
  /** Where `what` leads, when it is another thing. */
  to?: string;
  /** What pressing it shows, in place of where it leads. */
  onClick?: () => void;
  /** It is what went wrong. */
  bad?: boolean;
  /** A line of its own under it, in somebody's words. */
  note?: string;
  at?: string;
}) => (
  <li className="group/step flex gap-3">
    <span className="flex w-2 shrink-0 flex-col items-center pt-2">
      <i
        className={cn(
          "size-2 rounded-full border-[1.5px]",
          p.bad ? "border-loss bg-loss" : "border-muted-foreground",
        )}
      />
      <i className="mt-1.5 -mb-0.5 w-px flex-1 bg-border group-last/step:invisible" />
    </span>
    <p className="min-w-0 pb-5 text-sm leading-6 text-muted-foreground">
      {p.who} {p.did}{" "}
      {p.to ? (
        <Link to={p.to} className="font-medium text-foreground underline underline-offset-4">
          {p.what}
        </Link>
      ) : p.onClick ? (
        <button
          type="button"
          onClick={p.onClick}
          // Pressed in a line of text, it is as high as anything pressed may be.
          className="-my-1.5 inline-block min-h-9 cursor-pointer py-1.5 font-medium text-foreground underline underline-offset-4"
        >
          {p.what}
        </button>
      ) : (
        <span className={cn("font-medium wrap-anywhere", p.bad ? "text-loss" : "text-foreground")}>
          {p.what}
        </span>
      )}
      {p.note && <span className="block wrap-anywhere">{p.note}</span>}
      {p.at && <span className="block text-xs leading-5 text-faint">{ago(p.at)}</span>}
    </p>
  </li>
);

/** The sign of a thing of the platform itself: a setting, a user, a key. */
export const Emblem = ({ icon: Icon, className }: { icon: LucideIcon; className?: string }) => (
  <span
    aria-hidden
    className="flex size-9 shrink-0 items-center justify-center rounded-full bg-card"
  >
    <Icon className={cn("size-[1.0625rem]", className)} />
  </span>
);

const line =
  "flex min-h-[4.25rem] w-full items-center gap-4 px-5 py-2.5 text-left outline-none md:rounded-2xl";
/** One thing in a list. What is new is bold, what is over is dim; nothing divides them. */
export function Row(p: {
  to?: string;
  search?: Record<string, unknown>;
  onClick?: () => void;
  face?: ReactNode;
  of?: TagOf;
  fresh?: boolean;
  dim?: boolean;
  title: ReactNode;
  /** At the end of the first line. */
  aside?: ReactNode;
  under?: ReactNode;
  /** At the end of the line beneath, so that the title keeps its whole width. */
  end?: ReactNode;
  right?: ReactNode;
  /** Its words are the message itself: they are not cut. */
  whole?: boolean;
}) {
  const inside = (
    <>
      {p.face}
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "flex justify-between gap-3 text-[0.9375rem] leading-6",
            p.dim ? "text-dim" : p.fresh ? "font-semibold text-title" : "text-foreground",
          )}
        >
          <span className={p.whole ? "line-clamp-3 wrap-anywhere" : "truncate"}>
            {p.of && <Tag of={p.of} />}
            {p.title}
          </span>
          {p.aside}
        </span>
        {(p.under || p.end) && (
          <span
            className={cn(
              "flex gap-3 text-[0.8125rem] leading-5 tabular-nums",
              p.dim ? "text-faint" : "text-muted-foreground",
            )}
          >
            <span
              className={cn("min-w-0 flex-1", p.whole ? "line-clamp-3 wrap-anywhere" : "truncate")}
            >
              {p.under}
            </span>
            {p.end && <span className="shrink-0 text-dim">{p.end}</span>}
          </span>
        )}
      </span>
      {p.right}
    </>
  );
  const press = cn(line, "hover:bg-accent focus-visible:bg-accent active:bg-accent");
  return p.to ? (
    <Link to={p.to} search={p.search as never} onClick={p.onClick} className={press}>
      {inside}
    </Link>
  ) : p.onClick ? (
    <button type="button" onClick={p.onClick} className={press}>
      {inside}
    </button>
  ) : (
    <div className={line}>{inside}</div>
  );
}
/** Two or three parts of a line, kept apart by space. */
export const Parts = ({ children }: { children: ReactNode }) => (
  <span className="inline-flex max-w-full gap-2 align-bottom *:shrink-0">{children}</span>
);
/** The one part of them that may be long: it is cut, so that the others are read whole. */
export const Long = ({ children }: { children: ReactNode }) => (
  <span className="min-w-0 shrink! truncate">{children}</span>
);
/** A word to press at the end of a row, quieter than the row. */
export const Quiet = (p: { label: string; onClick: () => void; children: ReactNode }) => (
  <GlassButton size="sm" aria-label={p.label} onClick={p.onClick} className="font-normal!">
    {p.children}
  </GlassButton>
);
export const Empty = ({ children }: { children: ReactNode }) => (
  <div className="pointer-events-none fixed inset-0 flex flex-col items-center justify-center gap-6 px-6 py-6 text-center text-sm text-dim">
    <svg
      viewBox="0 0 92 72"
      aria-hidden
      className="h-[4.5rem] w-[5.75rem] fill-none stroke-current stroke-[1.5]"
      strokeLinejoin="round"
    >
      <path className="text-foreground" stroke="currentColor" d="M14 34 46 18l32 16-32 16z" />
      <path d="M14 34v6l32 16 32-16v-6" />
      <path className="opacity-45" d="M14 46v4l32 16 32-16v-4" />
      <path className="text-foreground" stroke="currentColor" d="m36 34 7 4 13-7" />
    </svg>
    <p>{children}</p>
  </div>
);

export function Loading(p: { title: string; back?: string; children?: ReactNode }) {
  const { title, back } = p;
  const rows = (
    <>
      <GrayRows />
      {p.children}
    </>
  );
  return back ? (
    <Sub title={title} back={back}>
      {rows}
    </Sub>
  ) : (
    <Page title={title}>{rows}</Page>
  );
}
export const Failed = ({ error }: { error: unknown }) => (
  <Sub title="出错了" back="/">
    <Empty>{error instanceof Error ? error.message : "页面出错了"}</Empty>
  </Sub>
);

/** Text that depends on the clock, read again every second. */
export function Tick({ f }: { f: () => string }) {
  const [, again] = useState(0);
  useEffect(() => {
    const t = setInterval(() => again((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{f()}</>;
}

const banner =
  "mx-3 mb-2 flex min-h-11 items-center gap-2.5 rounded-[1.375rem] py-1.5 pr-1.5 pl-4 text-sm";
export const Warn = (p: {
  icon?: LucideIcon;
  bad?: boolean;
  children: ReactNode;
  right?: ReactNode;
}) => (
  <div
    role="status"
    className={cn(
      banner,
      p.bad ? "bg-destructive/12 text-destructive" : "bg-warning/12 text-warning",
    )}
  >
    {p.icon && <p.icon className="size-[1.0625rem] shrink-0" />}
    <span className="min-w-0 flex-1 py-1 pr-2.5">{p.children}</span>
    {p.right}
  </div>
);
export const SIGNABLE = ["waiting", "resign"];
/** What waits for the owner: orders to sign and versions to review. */
export const toDo = (b?: Board): number =>
  b
    ? b.orders.filter((o) => SIGNABLE.includes(o.state) && !b.signed.includes(o.id)).length +
      b.versions.length
    : 0;
