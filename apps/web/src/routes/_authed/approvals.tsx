import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { BottomSheet } from "@sunshine/ui/components/motion/bottom-sheet";
import { SharedLayoutBg } from "@sunshine/ui/components/motion/shared-layout-bg";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { Circle, CircleAlert, FileText, Receipt } from "@sunshine/ui/icons";
import { cn } from "@sunshine/ui/lib/utils";
import { Link, createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useWide } from "@/components/dialog";
import { OrderApproval, type PendingItem } from "@/components/order-approval";
import { Empty, PageHead } from "@/components/page";
import { useServerNow } from "@/components/run-controls";
import { ago } from "@/lib/ago";
import { agentLabel, enableRow, type EnableRow } from "@/lib/enable-row";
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
import { waits } from "@/lib/waiting";

type Tab = "orders" | "strategies";

export const Route = createFileRoute("/_authed/approvals")({
  // A link that knows what it leads to names the tab; the plain nav link names none.
  validateSearch: (q: Record<string, unknown>): { tab?: Tab } =>
    q.tab === "orders" || q.tab === "strategies" ? { tab: q.tab } : {},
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
 * One thing in the list, laid out as Linear's inbox: an icon for what it is, its number then
 * its title, a line saying what happened, and on the right its state over how long ago. A row
 * that no longer needs the human is dimmed, as Linear dims what was read. It is called, not
 * rendered as a component: the shared background puts its surface into each `li` it is given
 * directly, and lays the row's content out through the last child.
 */
function row(
  key: string,
  p: {
    icon: ReactNode;
    index: string | null;
    title: ReactNode;
    line: ReactNode;
    state?: ReactNode;
    when: string;
    dim?: boolean;
    action?: ReactNode;
    testId?: string;
  },
) {
  return (
    <li
      key={key}
      data-testid={p.testId}
      className={cn(
        "relative px-3 py-3 lg:px-4 [&>:last-child]:flex [&>:last-child]:items-start [&>:last-child]:gap-3",
        p.dim && "opacity-50",
      )}
    >
      <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-4">
        {p.icon}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* The title wraps rather than hide what an order does. */}
        <span className="text-base font-medium break-words">{p.title}</span>
        <span className="truncate text-sm text-muted-foreground">{p.line}</span>
      </div>
      {p.action ?? (
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span className="[&_svg]:size-4">{p.state}</span>
          <span suppressHydrationWarning className="text-sm text-muted-foreground">
            {p.when}
          </span>
        </div>
      )}
    </li>
  );
}

/** The number comes first, as Linear puts an issue's key before its title. */
function Titled(props: { index: string | null; children: ReactNode }) {
  return (
    <>
      {props.index !== null && <span className="mr-2 text-muted-foreground">{props.index}</span>}
      {props.children}
    </>
  );
}

const WAITING = <Circle aria-label="等你处理" className="text-warning" />;
const OVERTAKEN = <Circle aria-label="已过期" className="text-muted-foreground" />;
const UNREADABLE = <CircleAlert aria-label="无法读取" className="text-destructive" />;

// The link's box covers the whole row; its outline shows where the keyboard is.
const ROW_LINK =
  "after:absolute after:inset-0 after:rounded-2xl focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-ring";

function Pending() {
  const { items, requests, held } = Route.useLoaderData();
  const { tab: asked } = Route.useSearch();
  const navigate = useNavigate();
  // Hashed in the browser; until then a request's row shows the strategy's id.
  const [rows, setRows] = useState<Map<string, EnableRow>>(new Map());
  useEffect(() => {
    void Promise.all(requests.map(enableRow)).then((r) =>
      setRows(new Map(r.map((one) => [one.hash, one]))),
    );
  }, [requests]);
  // Fixed while the page is open, so the server's markup and the browser's agree.
  const [now] = useState(() => Date.now());
  const wide = useWide();
  const router = useRouter();
  const [sheet, setSheet] = useState<string | null>(null);
  const heldRows = useHeldRows(held.items, held.holdSecs, held.now);

  const orderRows = items.map((item) => {
    const r = pendingRow(item);
    return row(item.id, {
      icon: <Receipt />,
      index: r.index,
      title: (
        <Link
          to="/approve/$id"
          params={{ id: item.id }}
          className={ROW_LINK}
          onClick={(e) => {
            // A phone reviews the order in a sheet over this list (#72 phone 3).
            if (wide) return;
            e.preventDefault();
            setSheet(item.id);
          }}
        >
          <Titled index={r.index}>{r.what}</Titled>
        </Link>
      ),
      line:
        r.code === null ? (
          "无法读取"
        ) : (
          <>
            {`${r.strategy} 等你批准`}
            <span className="ml-3">{r.code}</span>
          </>
        ),
      state: r.code === null ? UNREADABLE : WAITING,
      when: ago(item.submittedAt, now),
    });
  });

  // What still needs the human comes first; versions a newer one replaced follow, dimmed.
  const requestRows = requests
    .filter((r) => !r.live && !r.rejected)
    .map((r) => ({ r, one: rows.get(r.manifest) }))
    .sort((a, b) => Number(a.one?.state === "已过期") - Number(b.one?.state === "已过期"));
  const strategyRows = requestRows.map(({ r, one }) => {
    const version = r.approvedManifest === null ? "首个版本" : "新版本";
    const agent = one?.agent ?? agentLabel(r.agentName);
    const state = one?.state;
    return row(r.manifest, {
      icon: <FileText />,
      index: r.strategy,
      title: (
        <Link to="/manifest/$hash" params={{ hash: r.manifest }} className={ROW_LINK}>
          <Titled index={r.strategy}>
            {one !== undefined && one.title !== r.strategy ? one.title : null}
          </Titled>
        </Link>
      ),
      line:
        state === "已过期"
          ? "已被新版本取代"
          : state === "无法读取"
            ? "无法读取"
            : `${agent} 提交了${version}，等你审核`,
      state: state === "已过期" ? OVERTAKEN : state === "无法读取" ? UNREADABLE : WAITING,
      when: ago(r.requestedAt, now),
      dim: state === "已过期",
    });
  });
  const waitingVersions = requests.filter(waits).length;
  // With no tab named, it opens on what waits: orders first, then versions.
  const tab: Tab = asked ?? (items.length === 0 && waitingVersions > 0 ? "strategies" : "orders");

  const list = tab === "orders" ? [...orderRows, ...heldRows.rows] : strategyRows;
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
      <div className="flex flex-col gap-6">
        <Tabs
          value={tab}
          onValueChange={(t) =>
            void navigate({
              to: "/approvals",
              search: { tab: t as Tab },
              replace: true,
            })
          }
        >
          <TabsList>
            {/* Each count is what still waits for the human, as Linear counts its tabs. */}
            <TabsTrigger value="orders">{`订单 ${items.length}`}</TabsTrigger>
            <TabsTrigger value="strategies">{`策略 ${waitingVersions}`}</TabsTrigger>
          </TabsList>
        </Tabs>
        {list.length === 0 ? (
          <Empty>{tab === "orders" ? "暂无待批准的订单" : "暂无待审核的策略"}</Empty>
        ) : (
          <SharedLayoutBg
            as="ul"
            aria-label={tab === "orders" ? "订单" : "策略"}
            inset={0}
            className="-mx-3 w-auto lg:-mx-4"
          >
            {list}
          </SharedLayoutBg>
        )}
        {tab === "orders" && heldRows.error !== null && (
          <p className="text-sm text-destructive">{heldRows.error}</p>
        )}
      </div>
    </>
  );
}

/**
 * Orders the human approved that the signer still holds (#72), as rows after those waiting:
 * each counts the hold down and can be undone with no signature, as in Telegram. The countdown
 * is this console's estimate from the signer's `accepted` receipt; the signer's own clock
 * decides. An order leaves the list once the signer places it or voids it.
 */
function useHeldRows(items: HeldItem[], holdSecs: number, serverNow: string) {
  const router = useRouter();
  const action = useAction();
  const now = useServerNow(serverNow);
  const stages = items.map((item) => ({ item, s: approvalStage(item, holdSecs, now) }));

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

  const rows = stages.map(({ item, s }) => {
    const r = pendingRow(item);
    return row(`held:${item.id}`, {
      testId: "held-approval",
      icon: <Receipt />,
      index: r.index,
      title: <Titled index={r.index}>{r.what}</Titled>,
      line: (
        <>
          {`${r.strategy} 已批准`}
          {r.code !== null && <span className="ml-3">{r.code}</span>}
        </>
      ),
      when: ago(item.approvedAt, now),
      action:
        s.kind === "held" ? (
          <StatefulButton
            variant="secondary"
            className="shrink-0"
            {...action.button(`undo:${item.id}`)}
            onClick={() => void undo(item.id)}
          >
            撤销
            <span className="font-mono tabular-nums text-muted-foreground">{`${s.left} s`}</span>
          </StatefulButton>
        ) : (
          <Button variant="secondary" className="shrink-0" disabled>
            {s.kind === "undone" ? "已撤销" : waitingWord(["signer"])}
          </Button>
        ),
    });
  });
  return { rows, error: action.error };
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
