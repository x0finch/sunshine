import { Button, buttonVariants, StatefulButton } from "@sunshine/ui/components/motion/button";
import { SharedLayoutBg } from "@sunshine/ui/components/motion/shared-layout-bg";
import { cn } from "@sunshine/ui/lib/utils";
import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import {
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { BottomSheet } from "@sunshine/ui/components/motion/bottom-sheet";
import { Badge } from "@/components/badge";
import { useWide } from "@/components/dialog";
import { OrderApproval, type PendingItem } from "@/components/order-approval";
import { Empty, PageHead, Section } from "@/components/page";
import { useServerNow } from "@/components/run-controls";
import { ago } from "@/lib/ago";
import { agentLabel, enableRow, type EnableRow } from "@/lib/enable-row";
import { MODE } from "@/lib/manifest";
import { pendingRow } from "@/lib/pending-row";
import { approvalStage, waitingWord } from "@/lib/requests";
import type { ApprovalContext } from "@/lib/approval-context";
import {
  getPending,
  getPendingContext,
  listEnableRequests,
  listHeld,
  listPending,
  undoApproval,
} from "@/lib/server/console-fns";
import type { HeldItem } from "@/lib/server/tables";
import { useAction } from "@/lib/use-action";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/approvals")({
  loader: async () => {
    const [items, requests, held] = await Promise.all([
      listPending(),
      listEnableRequests(),
      listHeld(),
    ]);
    return { items, requests, held };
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
  const { items, requests, held } = Route.useLoaderData();
  // Hashed in the browser; until then a request's row shows no code.
  const [rows, setRows] = useState<Map<string, EnableRow>>(new Map());
  useEffect(() => {
    void Promise.all(requests.map(enableRow)).then((r) =>
      setRows(new Map(r.map((row) => [row.hash, row]))),
    );
  }, [requests]);
  // Fixed while the page is open, so the server's markup and the browser's agree.
  const [now] = useState(() => Date.now());
  const wide = useWide();
  const router = useRouter();
  const [sheet, setSheet] = useState<string | null>(null);

  return (
    <>
      <PageHead title="审批" />
      <BottomSheet
        open={sheet !== null}
        onOpenChange={(o) => !o && setSheet(null)}
        snapPoints={["auto"]}
        labels={{ label: "订单", close: "关闭" }}
      >
        {sheet !== null && (
          <SheetOrder
            id={sheet}
            onDone={async () => {
              setSheet(null);
              await router.invalidate();
            }}
          />
        )}
      </BottomSheet>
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
                    <Link
                      to="/approve/$id"
                      params={{ id: item.id }}
                      className={REVIEW}
                      onClick={(e) => {
                        // A phone reviews the order in a sheet over this list (#72 phone 3).
                        if (wide) return;
                        e.preventDefault();
                        setSheet(item.id);
                      }}
                    >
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
      {held.items.length > 0 && <Held items={held.items} holdSecs={held.holdSecs} now={held.now} />}
    </>
  );
}

/**
 * Orders the human approved that the signer still holds (#72): each counts the hold down and can
 * be undone with no signature, as in Telegram. The countdown is this console's estimate from the
 * signer's `accepted` receipt; the signer's own clock decides. An order leaves the list once the
 * signer places it or voids it.
 */
function Held(props: { items: HeldItem[]; holdSecs: number; now: string }) {
  const router = useRouter();
  const action = useAction();
  const now = useServerNow(props.now);
  const stages = props.items.map((item) => ({ item, s: approvalStage(item, props.holdSecs, now) }));

  // When a hold ends, read again; while an order waits for the signer, read again every few
  // seconds until it leaves the list.
  const holding = stages.filter((x) => x.s.kind === "held").length;
  const waiting = stages.some((x) => x.s.kind !== "held");
  const was = useRef(holding);
  useEffect(() => {
    if (holding < was.current) void router.invalidate();
    was.current = holding;
  }, [holding, router]);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void router.invalidate(), 3000);
    return () => clearInterval(timer);
  }, [waiting, router]);

  const undo = (id: string) =>
    action.run(
      `undo:${id}`,
      async () => {
        await undoApproval({ data: id });
        await router.invalidate();
      },
      "sending",
    );

  return (
    <Section title="已批准，等待下单" aside={`批准后 ${props.holdSecs} 秒内可撤销`}>
      <ul aria-label="已批准，等待下单" className="-mx-3 flex flex-col lg:-mx-4">
        {stages.map(({ item, s }) => {
          const { text, line } = pendingRow(item);
          return (
            <li key={item.id} data-testid="held-approval" className="px-3 py-4 lg:px-4">
              <div className="flex items-center gap-4">
                <Item
                  kind={<Badge>订单</Badge>}
                  title={text}
                  meta={line === null ? "无法读取" : <span className="font-mono">{line}</span>}
                  when={ago(item.approvedAt, now)}
                  review={
                    s.kind === "held" ? (
                      <StatefulButton
                        variant="secondary"
                        className="shrink-0"
                        {...action.button(`undo:${item.id}`)}
                        onClick={() => void undo(item.id)}
                      >
                        撤销
                        <span className="font-mono tabular-nums text-muted-foreground">{`· ${s.left} s`}</span>
                      </StatefulButton>
                    ) : (
                      <Button variant="secondary" className="shrink-0" disabled>
                        {s.kind === "undone" ? "已撤销" : waitingWord(["signer"])}
                      </Button>
                    )
                  }
                />
              </div>
            </li>
          );
        })}
      </ul>
      {action.error !== null && <p className="text-sm text-destructive">{action.error}</p>}
    </Section>
  );
}

/** One pending order read for the phone's sheet; it reads the same server functions as its page. */
function SheetOrder(props: { id: string; onDone: () => Promise<void> }) {
  const [data, setData] = useState<{
    item: PendingItem | null;
    context: ApprovalContext | null;
  } | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all([
      getPending({ data: props.id }),
      getPendingContext({ data: props.id }).catch(() => null),
    ]).then(([item, context]) => live && setData({ item, context }));
    return () => {
      live = false;
    };
  }, [props.id]);
  if (data === null) return <div className="h-96" />;
  if (data.item === null)
    return <p className="py-10 text-center text-muted-foreground">该订单已不在待审批中</p>;
  return (
    <div className="px-4 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <OrderApproval
        named
        id={props.id}
        item={data.item}
        context={data.context}
        onApproved={props.onDone}
      />
    </div>
  );
}
