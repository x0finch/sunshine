// One order waiting for the human, or what became of it, as Linear's issue page lays an issue
// out: the way back, the order as its title, its properties, its activity, and the approval at
// the bottom. The route reads and checks everything; this only shows it.
import { StatefulButton, buttonVariants } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { Link } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import {
  ActivityList,
  Actions,
  BarLine,
  Crumbs,
  Mark,
  Prop,
  Props,
} from "@/components/approval-parts";
import { Reject } from "@/components/reject";
import { compare, type Comparison } from "@/lib/compare";
import { orderTone, orderWord, type Activity, type OrderStage } from "@/lib/story";
import type { useAction } from "@/lib/use-action";

export interface OrderPageProps {
  /** `#7`, the order's number in Telegram; null when the item cannot give one. */
  index: string | null;
  /** What it does: side, size, contract and price. */
  title: string;
  /** The strategy as a person names it, with the version it runs and where. */
  strategy: string;
  version: number | null;
  env: string | null;
  subaccount: string | null;
  /** The opens today against the cap, as the risk limits count them; null when not known. */
  risk: string | null;
  /** The position it moves, before and after; null when not known. */
  position: string | null;
  stage: OrderStage;
  activity: Activity[];
  now: number;
  /** False when the body does not hash to its id: nothing may be approved. */
  sound: boolean | undefined;
  action: ReturnType<typeof useAction>;
  onApprove: () => void;
  onReject: (reason: string) => Promise<void>;
  onUndo: () => void;
  nothingElse: boolean;
}

export function OrderPage(p: OrderPageProps) {
  return (
    <div className="flex flex-col gap-6">
      <Crumbs
        items={[
          { label: "审批", to: "/approvals", search: { tab: "orders" } },
          { label: p.strategy },
          { label: p.index ?? "订单" },
        ]}
      />
      <h1 className="text-lg leading-7 font-semibold break-words">{p.title}</h1>
      <Props>
        <Prop label="状态">
          <Mark tone={orderTone(p.stage)} />
          {orderWord(p.stage)}
        </Prop>
        <Prop label="策略">
          {[p.version === null ? p.strategy : `${p.strategy} v${p.version}`, p.env]
            .filter((x) => x !== null)
            .join("，")}
        </Prop>
        {p.subaccount !== null && <Prop label="子账户">{p.subaccount}</Prop>}
        {p.position !== null && <Prop label="持仓">{p.position}</Prop>}
        {p.risk !== null && <Prop label="风控">{p.risk}</Prop>}
      </Props>
      <ActivityList items={p.activity} now={p.now} />
      <OrderActions {...p} />
    </div>
  );
}

function OrderActions(p: OrderPageProps) {
  const s = p.stage;
  const back = (
    <Link
      to="/approvals"
      search={{ tab: "orders" }}
      className={buttonVariants({ variant: "secondary" })}
    >
      回到审批
    </Link>
  );
  let body: ReactNode;
  if (s.kind === "waiting") {
    body = (
      <>
        {p.sound === false && (
          <p className="text-sm text-destructive">订单内容与其哈希不符，不可批准。</p>
        )}
        <div className="flex gap-3">
          {/* An order whose content does not match its hash may still be refused. */}
          <Reject
            title={`拒绝 ${p.index ?? "这张单"}`}
            action={p.action}
            send={p.onReject}
            className="flex-1"
            size="lg"
          />
          {p.sound !== false && (
            <StatefulButton
              size="lg"
              className="flex-[2]"
              {...p.action.button("approve")}
              disabled={p.sound !== true || p.action.busy}
              icon={<Fingerprint />}
              onClick={p.onApprove}
            >
              用通行密钥批准
            </StatefulButton>
          )}
        </div>
      </>
    );
  } else if (s.kind === "held") {
    body = (
      <BarLine
        action={
          <StatefulButton variant="secondary" {...p.action.button("undo")} onClick={p.onUndo}>
            撤销
            <span className="font-mono text-muted-foreground tabular-nums">{`${s.left} s`}</span>
          </StatefulButton>
        }
      >
        {`已批准，${s.left} 秒后下单`}
      </BarLine>
    );
  } else if (s.kind === "sending") {
    body = <BarLine>已批准，等签名机下单</BarLine>;
  } else {
    body = (
      <BarLine action={back}>
        {p.nothingElse ? `${s.word}。没有别的等你处理。` : `${s.word}。`}
      </BarLine>
    );
  }
  return (
    <Actions>
      {body}
      {(p.action.errorOf("approve") ?? p.action.errorOf("undo")) && (
        <p className="text-sm text-destructive">
          {p.action.errorOf("approve") ?? p.action.errorOf("undo")}
        </p>
      )}
    </Actions>
  );
}

/** The hash this browser recomputed from the body: undefined while computing, null if it does
 * not match the id. Kept with the id it was computed for, so a result for another item is
 * never shown. */
export function useComparison(
  item: { id: string; body: Record<string, unknown> } | null,
  id: string,
): Comparison | null | undefined {
  const [result, setResult] = useState<{ id: string; c: Comparison | null } | null>(null);
  useEffect(() => {
    if (item)
      void compare(item.body, id)
        .then((c) => setResult({ id, c: item.id === id ? c : null }))
        .catch(() => setResult({ id, c: null }));
  }, [item, id]);
  return result?.id === id ? result.c : undefined;
}
