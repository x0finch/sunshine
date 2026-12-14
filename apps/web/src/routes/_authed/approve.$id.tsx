import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Crumbs } from "@/components/approval-parts";
import { OrderPage, useComparison } from "@/components/order-page";

import { useNext } from "@/components/use-next";
import { describeParts } from "@/lib/describe";
import { ENV_LABEL, envOf } from "@/lib/env";
import { subaccountTitle } from "@/lib/library";
import { pendingRow } from "@/lib/pending-row";
import {
  getOrder,
  getPendingContext,
  listSubaccountNames,
  rejectPending,
  submitApproval,
  undoApproval,
} from "@/lib/server/console-fns";
import { orderActivity, orderStage } from "@/lib/story";
import { passkeyOver, useAction } from "@/lib/use-action";
import { useClock } from "@/lib/use-clock";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/approve/$id")({
  loader: async ({ params }) => {
    const [order, context, names] = await Promise.all([
      getOrder({ data: params.id }),
      // Beside the order only: without them the order is still shown and can be approved.
      getPendingContext({ data: params.id }).catch(() => null),
      listSubaccountNames().catch(() => ({}) as Record<string, string>),
    ]);
    return { order, context, names };
  },
  head,
  component: Approve,
});

// The route keeps its component when the next order opens in it, so each order gets its own:
// what the human did, the auto-advance and the server clock's offset belong to one order.
function Approve() {
  const { id } = Route.useParams();
  return <ApproveOrder key={id} id={id} />;
}

function ApproveOrder({ id }: { id: string }) {
  const { order, context, names } = Route.useLoaderData();
  const router = useRouter();
  const action = useAction();
  const next = useNext({ kind: "order", id });
  const comparison = useComparison(order, id);
  const [acted, setActed] = useState(false);
  // The hold is counted on the server's clock, as the signer counts it.
  const [offset] = useState(() => (order === null ? 0 : Date.parse(order.now) - Date.now()));
  const now = useClock() + offset;
  const stage = order === null ? null : orderStage(order, now);

  const moving =
    stage !== null &&
    (stage.kind === "held" ||
      stage.kind === "sending" ||
      (stage.kind === "done" && stage.tone === "moving"));
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => void router.invalidate(), 2000);
    return () => clearInterval(timer);
  }, [moving, router]);

  // Once the hold is over the human's part is done: on to the next thing that waits.
  const moved = useRef(false);
  const over = stage !== null && stage.kind !== "waiting" && stage.kind !== "held";
  useEffect(() => {
    if (!acted || !over || moved.current) return;
    moved.current = true;
    void next.go();
  }, [acted, over, next]);

  if (order === null || stage === null)
    return (
      <div className="flex flex-col gap-6">
        <Crumbs
          items={[
            { label: "审批", to: "/approvals", search: { tab: "orders" } },
            { label: "订单" },
          ]}
        />
        <p className="text-muted-foreground">没有这张订单</p>
      </div>
    );

  const approve = () =>
    action.run(
      "approve",
      async (step) => {
        if (!comparison) return;
        const assertion = await passkeyOver(step, comparison.hash);
        await submitApproval({ data: { item: comparison.hash, assertion } });
        setActed(true);
        await router.invalidate();
      },
      "connecting",
    );
  const reject = async (reason: string) => {
    await rejectPending({ data: reason === "" ? { item: id } : { item: id, reason } });
    setActed(true);
    await router.invalidate();
  };
  const undo = () =>
    action.run(
      "undo",
      async () => {
        await undoApproval({ data: id });
        setActed(true);
        await router.invalidate();
      },
      "sending",
    );

  const row = pendingRow(order);
  const parts = describeParts(order.body);
  const s = order.strategy;
  const name = s?.name ?? parts.strategy;
  const env = envOf(order.body.env);
  const position = context?.position ?? null;
  return (
    <OrderPage
      index={row.index}
      title={row.what === parts.strategy ? "订单" : row.what}
      strategy={name}
      version={s?.version ?? null}
      env={ENV_LABEL[env]}
      subaccount={s?.subaccountUid == null ? null : subaccountTitle(s.subaccountUid, names)}
      position={position === null ? null : `${position.before} → ${position.after}`}
      stage={stage}
      activity={orderActivity(order, name)}
      now={now}
      sound={comparison === undefined ? undefined : comparison !== null}
      action={action}
      onApprove={() => void approve()}
      onReject={reject}
      onUndo={() => void undo()}
      nothingElse={next.nothingElse}
    />
  );
}
