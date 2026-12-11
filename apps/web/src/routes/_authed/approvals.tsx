import { buttonVariants } from "@sunshine/ui/components/motion/button";
import { SharedLayoutBg } from "@sunshine/ui/components/motion/shared-layout-bg";
import { cn } from "@sunshine/ui/lib/utils";
import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useState, type FocusEvent, type MouseEvent, type ReactNode } from "react";
import { Badge } from "@/components/badge";
import { Empty, PageHead } from "@/components/page";
import { ago } from "@/lib/ago";
import { agentLabel, enableRow, type EnableRow } from "@/lib/enable-row";
import { MODE } from "@/lib/manifest";
import { pendingRow } from "@/lib/pending-row";
import { listEnableRequests, listPending } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/approvals")({
  loader: async () => {
    const [items, requests] = await Promise.all([listPending(), listEnableRequests()]);
    return { items, requests };
  },
  head,
  component: Pending,
});

/**
 * One thing waiting for the human: what it is, what it does, and the way to its review page.
 * The 审核 link covers the row, so a press anywhere on it opens the review.
 */
// The shared background puts its surface and one element holding the item's content into the
// item; that element lays the content out.
function Li(props: {
  children: ReactNode;
  className?: string;
  onMouseEnter?: (event: MouseEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
}) {
  return (
    <li
      onMouseEnter={props.onMouseEnter}
      onFocus={props.onFocus}
      className={cn(
        "px-3 py-4 lg:px-4 [&>:last-child]:flex [&>:last-child]:items-center [&>:last-child]:gap-4",
        props.className,
      )}
    >
      {props.children}
    </li>
  );
}

function Item(props: {
  kind: ReactNode;
  title: string;
  meta: ReactNode;
  when: string;
  review: ReactNode;
}) {
  return (
    <>
      <span className="shrink-0">{props.kind}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-base font-medium">{props.title}</span>
        <span className="truncate text-sm text-muted-foreground">{props.meta}</span>
      </div>
      <span
        suppressHydrationWarning
        className="shrink-0 text-xs text-muted-foreground max-lg:hidden"
      >
        {props.when}
      </span>
      {props.review}
    </>
  );
}

const REVIEW = buttonVariants({
  variant: "secondary",
  size: "sm",
  className:
    "shrink-0 after:absolute after:-inset-x-3 after:-inset-y-4 after:rounded-2xl focus-visible:outline-2 focus-visible:outline-ring lg:after:-inset-x-4",
});

function Pending() {
  const { items, requests } = Route.useLoaderData();
  // Hashed in the browser; until then a request's row shows no code.
  const [rows, setRows] = useState<Map<string, EnableRow>>(new Map());
  useEffect(() => {
    void Promise.all(requests.map(enableRow)).then((r) =>
      setRows(new Map(r.map((row) => [row.hash, row]))),
    );
  }, [requests]);
  // Fixed while the page is open, so the server's markup and the browser's agree.
  const [now] = useState(() => Date.now());

  return (
    <>
      <PageHead title="审批" />
      {items.length + requests.length === 0 ? (
        <Empty>暂无待审批</Empty>
      ) : (
        <SharedLayoutBg as="ul" aria-label="待审批" inset={0} className="-mx-3 w-auto lg:-mx-4">
          {items.map((item) => {
            const { text, line } = pendingRow(item);
            return (
              <Li key={item.id}>
                <Item
                  kind={<Badge tone="warning">订单</Badge>}
                  title={text}
                  meta={line === null ? "无法读取" : <span className="font-mono">{line}</span>}
                  when={ago(item.submittedAt, now)}
                  review={
                    <Link to="/approve/$id" params={{ id: item.id }} className={REVIEW}>
                      审核
                    </Link>
                  }
                />
              </Li>
            );
          })}
          {requests.map((r) => {
            const row = rows.get(r.manifest);
            const version = r.approvedManifest === null ? "首个版本" : "新版本";
            const words = [
              row?.agent ?? agentLabel(r.agentName),
              row?.mode ? MODE[row.mode] : null,
              version,
            ].filter((x) => x !== null);
            const meta = (
              <>
                {words.join(" · ")}
                {row?.code && <span className="font-mono">{` ${row.code}`}</span>}
                {row !== undefined && row.state !== "待审核" && ` · ${row.state}`}
              </>
            );
            return (
              <Li key={r.manifest}>
                <Item
                  kind={<Badge>策略</Badge>}
                  title={r.strategy}
                  meta={meta}
                  when={ago(r.requestedAt, now)}
                  review={
                    <Link to="/manifest/$hash" params={{ hash: r.manifest }} className={REVIEW}>
                      审核
                    </Link>
                  }
                />
              </Li>
            );
          })}
        </SharedLayoutBg>
      )}
    </>
  );
}
