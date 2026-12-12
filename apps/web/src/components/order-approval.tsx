import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import { EnvBadge } from "@/components/badge";
import { Reject, RejectedRows } from "@/components/reject";
import { Row, Rows } from "@/components/rows";
import type { ApprovalContext } from "@/lib/approval-context";
import { compare, type Comparison } from "@/lib/compare";
import { describeParts } from "@/lib/describe";
import { envOf } from "@/lib/env";
import { WARN_AT } from "@/lib/run-board";
import { getPending, rejectPending, submitApproval } from "@/lib/server/console-fns";
import { passkeyOver, useAction } from "@/lib/use-action";

export type PendingItem = NonNullable<Awaited<ReturnType<typeof getPending>>>;

// As the signer's digest writes it: `2026-12-09 09:10:00 UTC`.
const utc = (iso: string) =>
  iso.endsWith("Z") ? `${iso.replace("T", " ").slice(0, -1)} UTC` : iso;

/**
 * One pending order as #72 phone 3 draws it, on its own page on a wide screen and in a bottom
 * sheet on a phone. `comparison` is the hash this browser recomputed: the button is enabled
 * only when it matches the id. `onApproved` runs once the approval is sent.
 */
export function OrderApproval(props: {
  id: string;
  item: PendingItem;
  context: ApprovalContext | null;
  onApproved: () => Promise<void> | void;
  /** In a sheet the strategy has no page title, so its line names it. */
  named?: boolean;
}) {
  const { id, item, context } = props;
  const router = useRouter();
  const comparison = useComparison(item, id);
  const action = useAction();

  const approve = (hash: string) =>
    action.run(
      "approve",
      async (step) => {
        const assertion = await passkeyOver(step, hash);
        await submitApproval({ data: { item: hash, assertion } });
        await props.onApproved();
      },
      "connecting",
    );

  const reject = async (reason: string) => {
    await rejectPending({ data: reason === "" ? { item: id } : { item: id, reason } });
    await router.invalidate();
  };

  const body = item.body as { expires_at: string; env: string; subaccount: string };
  const env = envOf(body.env);
  const rejected = item.rejected;
  const parts = describeParts(item.body);
  const position = rejected === null ? (context?.position ?? null) : null;
  const today = rejected === null ? (context?.today ?? null) : null;
  return (
    <>
      {/* #72 phone 3: the code to compare with Telegram large, what is signed, three figures,
      then the approval full width. The rest is behind 详情. */}
      <section className="mx-auto flex w-full max-w-md flex-col items-center gap-10 text-center">
        {/* In a sheet the strategy and where it trades head the order; a page has them in its
        title. */}
        {props.named && (
          <div className="flex w-full items-center justify-between gap-4">
            <p className="truncate text-left text-lg font-semibold">{parts.strategy}</p>
            <EnvBadge env={env} />
          </div>
        )}
        <div className="flex flex-col items-center gap-3">
          <p className="font-mono text-4xl font-semibold tabular-nums">
            {comparison ? comparison.line : comparison === undefined ? "…" : "—"}
          </p>
          {comparison?.parent != null && (
            <p className="font-mono text-sm text-muted-foreground">{`原单 ${comparison.parent}`}</p>
          )}
        </div>
        <div className="flex flex-col items-center gap-2">
          {parts.doing !== null && <p className="text-base">{parts.doing}</p>}
          {parts.where !== null && (
            <p className="font-mono text-sm break-all text-muted-foreground">{parts.where}</p>
          )}
        </div>
        {rejected === null && (
          <dl className="grid w-full grid-cols-3 gap-6 text-left">
            <Fig label="持仓">
              {position === null ? "—" : `${position.before}→${position.after}`}
            </Fig>
            {/* The order's own P&L or notional needs the contract's multiplier and the
            position's average price, which the console does not have yet (#72 audit 4). */}
            <Fig label="这笔">—</Fig>
            <Fig label="今日订单">
              {today === null ? (
                "—"
              ) : (
                <span className={today.used >= today.cap * WARN_AT ? "text-warn" : undefined}>
                  {`${today.used}/${today.cap}`}
                </span>
              )}
            </Fig>
          </dl>
        )}
        {rejected === null && (
          <div className="flex w-full flex-col gap-3">
            {comparison === null ? (
              <p className="text-sm text-destructive">订单内容与其哈希不符，不可批准。</p>
            ) : (
              <StatefulButton
                size="lg"
                className="w-full"
                {...action.button("approve")}
                disabled={!comparison || action.busy}
                icon={<Fingerprint />}
                onClick={() => comparison && void approve(comparison.hash)}
              >
                用通行密钥批准
              </StatefulButton>
            )}
            {/* An order whose content does not match its hash may still be refused. */}
            <Reject className="w-full" title="拒绝该订单" action={action} send={reject} />
            {action.errorOf("approve") && (
              <p className="text-sm text-destructive">{action.errorOf("approve")}</p>
            )}
          </div>
        )}
        <Details>
          <Rows>
            <Row label="今日开单按">UTC</Row>
            <Row label="子账户">{body.subaccount}</Row>
            <Row label="有效至">{utc(body.expires_at)}</Row>
            <Row label="哈希" mono>
              {id}
            </Row>
            {rejected !== null && <RejectedRows rejected={rejected} />}
          </Rows>
        </Details>
      </section>
    </>
  );
}

/** The hash this browser recomputed from the body: undefined while computing, null if it does
 * not match the id. Kept with the id it was computed for, so a result for another item is
 * never shown. */
export function useComparison(item: PendingItem | null, id: string): Comparison | null | undefined {
  const [result, setResult] = useState<{ id: string; c: Comparison | null } | null>(null);
  useEffect(() => {
    if (item)
      void compare(item.body, id)
        .then((c) => setResult({ id, c: item.id === id ? c : null }))
        .catch(() => setResult({ id, c: null }));
  }, [item, id]);
  return result?.id === id ? result.c : undefined;
}

function Fig(props: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <dt className="text-xs text-muted-foreground">{props.label}</dt>
      <dd className="font-mono text-xl tabular-nums">{props.children}</dd>
    </div>
  );
}

/** What a careful reader checks besides the code: shown on a press (DESIGN.md §4). */
function Details(props: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex w-full flex-col gap-6 text-left">
      <Button variant="ghost" size="sm" className="self-center" onClick={() => setOpen(!open)}>
        {open ? "收起详情" : "详情"}
      </Button>
      {open && props.children}
    </div>
  );
}
