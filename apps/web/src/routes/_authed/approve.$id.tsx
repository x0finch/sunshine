import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import { Badge } from "@/components/badge";
import { DetailHead } from "@/components/page";
import { Reject, RejectedRows } from "@/components/reject";
import { Row, Rows } from "@/components/rows";
import { compare, type Comparison } from "@/lib/compare";
import { describeParts } from "@/lib/describe";
import { WARN_AT } from "@/lib/run-board";
import {
  getPending,
  getPendingContext,
  rejectPending,
  submitApproval,
} from "@/lib/server/console-fns";
import { passkeyOver, useAction } from "@/lib/use-action";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/approve/$id")({
  loader: async ({ params }) => {
    const [item, context] = await Promise.all([
      getPending({ data: params.id }),
      // Beside the order only: without it the order is still shown and can be approved.
      getPendingContext({ data: params.id }).catch(() => null),
    ]);
    return { item, context };
  },
  head,
  component: Approve,
});

// As the signer's digest writes it: `2026-12-09 09:10:00 UTC`.
const utc = (iso: string) =>
  iso.endsWith("Z") ? `${iso.replace("T", " ").slice(0, -1)} UTC` : iso;

const BACK = { to: "/approvals", label: "审批", here: "订单" } as const;

function Approve() {
  const { item, context } = Route.useLoaderData();
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const router = useRouter();
  // Kept with the id it was computed for, so a result for another item is never shown.
  const [result, setResult] = useState<{ id: string; c: Comparison | null } | null>(null);
  // undefined while the hash is computed, null when it does not match.
  const comparison = result?.id === id ? result.c : undefined;
  const action = useAction();

  useEffect(() => {
    if (item)
      void compare(item.body, id)
        .then((c) => setResult({ id, c: item.id === id ? c : null }))
        .catch(() => setResult({ id, c: null }));
  }, [item, id]);

  if (!item)
    return (
      <>
        <DetailHead back={BACK} title="订单" />
        <p className="text-muted-foreground">该订单已不在待审批中</p>
      </>
    );

  const approve = (hash: string) =>
    action.run(
      "approve",
      async (step) => {
        const assertion = await passkeyOver(step, hash);
        await submitApproval({ data: { item: hash, assertion } });
        await navigate({ to: "/approvals" });
      },
      "connecting",
    );

  const reject = async (reason: string) => {
    await rejectPending({ data: reason === "" ? { item: id } : { item: id, reason } });
    await router.invalidate();
  };

  const body = item.body as { expires_at: string; env: string; subaccount: string };
  const rejected = item.rejected;
  const parts = describeParts(item.body);
  const position = rejected === null ? (context?.position ?? null) : null;
  const today = rejected === null ? (context?.today ?? null) : null;
  return (
    <>
      <DetailHead
        back={BACK}
        title={parts.strategy}
        badge={
          rejected !== null ? (
            <Badge>已拒绝</Badge>
          ) : comparison === null ? (
            <Badge tone="danger">哈希不符</Badge>
          ) : undefined
        }
      />
      {/* #72 phone 3: the code to compare with Telegram large, what is signed, three figures,
          then the approval full width. The rest is behind 详情. */}
      <section className="mx-auto flex w-full max-w-md flex-col items-center gap-10 text-center">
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
            <Row label="环境">{body.env}</Row>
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
