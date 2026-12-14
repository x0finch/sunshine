// The approvals list, laid out as Linear's inbox: who acted, with a small mark of what they
// did; a dot and the number before the title while it waits; a line saying what happened; its
// state and how long ago on the right. Below a divider, what was handled or closed, dimmed.
import { SharedLayoutBg } from "@sunshine/ui/components/motion/shared-layout-bg";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { ArrowUp, Receipt } from "@sunshine/ui/icons";
import { cn } from "@sunshine/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { Mark, Who } from "@/components/approval-parts";
import type { InboxItem, InboxTab } from "@/lib/inbox";

// The link's box covers the whole row; its outline shows where the keyboard is.
const ROW_LINK =
  "after:absolute after:inset-0 after:rounded-2xl focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-ring";

/**
 * One row. It is called, not rendered as a component: the shared background puts its surface
 * into each `li` it is given directly, and lays the row's content out through the last child.
 */
function row(item: InboxItem, dim: boolean) {
  return (
    <li
      key={item.key}
      className={cn(
        "relative px-3 py-3 lg:px-4 [&>:last-child]:flex [&>:last-child]:items-center [&>:last-child]:gap-3",
        dim && "opacity-55",
      )}
    >
      <Who
        actor={item.actor}
        name={item.who}
        size="lg"
        badge={dim ? undefined : item.kind === "version" ? <ArrowUp /> : <Receipt />}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          className={cn("flex items-baseline gap-2 text-base break-words", !dim && "font-medium")}
        >
          {item.unread && (
            <span
              aria-label="未处理"
              className="size-2 shrink-0 self-center rounded-full bg-primary"
            />
          )}
          <Link {...item.link} className={cn("min-w-0", ROW_LINK)}>
            {item.index !== null && (
              <span className="mr-2 text-muted-foreground">{item.index}</span>
            )}
            {item.title}
          </Link>
        </span>
        <span className="truncate text-sm text-muted-foreground">{item.line}</span>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-2">
        {item.tone !== null && !dim && <Mark tone={item.tone} />}
        <span suppressHydrationWarning className="text-xs text-muted-foreground">
          {item.when}
        </span>
      </div>
    </li>
  );
}

export function Inbox(props: {
  tab: InboxTab;
  counts: Record<InboxTab, number>;
  onTab: (tab: InboxTab) => void;
  waiting: InboxItem[];
  history: InboxItem[];
}) {
  const label = props.tab === "orders" ? "订单" : "策略";
  return (
    <div className="flex flex-col gap-6">
      <Tabs value={props.tab} onValueChange={(t) => props.onTab(t as InboxTab)}>
        <TabsList>
          {/* Each count is what still waits for the human, as Linear counts its tabs. */}
          <TabsTrigger value="orders">
            订单
            <span className="ml-1.5 text-muted-foreground tabular-nums">{props.counts.orders}</span>
          </TabsTrigger>
          <TabsTrigger value="strategies">
            策略
            <span className="ml-1.5 text-muted-foreground tabular-nums">
              {props.counts.strategies}
            </span>
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <div className="flex flex-col">
        {props.waiting.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground lg:px-4">没有等你处理的</p>
        ) : (
          <SharedLayoutBg as="ul" aria-label={label} inset={0} className="-mx-3 w-auto lg:-mx-4">
            {props.waiting.map((i) => row(i, false))}
          </SharedLayoutBg>
        )}
        {props.history.length > 0 && (
          <>
            <div className="flex items-center gap-3 pt-6 pb-2">
              <span className="text-xs text-muted-foreground">历史</span>
              <span className="h-px flex-1 bg-border" />
            </div>
            <SharedLayoutBg
              as="ul"
              aria-label={`${label}历史`}
              inset={0}
              className="-mx-3 w-auto lg:-mx-4"
            >
              {props.history.map((i) => row(i, true))}
            </SharedLayoutBg>
          </>
        )}
      </div>
    </div>
  );
}
