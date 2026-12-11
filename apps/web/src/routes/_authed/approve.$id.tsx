import { StatefulButton } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Badge } from "@/components/badge";
import { ActionBar, DetailHead } from "@/components/page";
import { Reject, RejectedRows } from "@/components/reject";
import { Row, Rows } from "@/components/rows";
import { SignerLine } from "@/components/signer-line";
import { compare, type Comparison } from "@/lib/compare";
import { describe } from "@/lib/describe";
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
  return (
    <>
      <DetailHead
        back={BACK}
        title={describe(item.body)}
        badge={
          rejected !== null ? (
            <Badge>已拒绝</Badge>
          ) : comparison === null ? (
            <Badge tone="danger">哈希不符</Badge>
          ) : (
            <Badge tone="warning">待审批</Badge>
          )
        }
      />
      {comparison && (
        <SignerLine
          line={comparison.line}
          rows={comparison.parent === null ? undefined : [["原单", comparison.parent]]}
        />
      )}
      <Rows>
        {rejected === null && context?.position != null && (
          <Row label="持仓变化" mono>
            {`${context.position.before} → ${context.position.after}`}
          </Row>
        )}
        {rejected === null && context?.today != null && (
          <Row label="今日开单（UTC）" mono>
            <span
              className={
                context.today.used >= context.today.cap * WARN_AT ? "text-warn" : undefined
              }
            >{`${context.today.used}/${context.today.cap}`}</span>
          </Row>
        )}
        <Row label="环境">{body.env}</Row>
        <Row label="子账户">{body.subaccount}</Row>
        <Row label="有效至">{utc(body.expires_at)}</Row>
        <Row label="哈希" mono>
          {id}
        </Row>
        {rejected !== null && <RejectedRows rejected={rejected} />}
      </Rows>
      {rejected === null && (
        <ActionBar error={action.errorOf("approve")}>
          {comparison === null && (
            <p className="mr-auto text-sm text-destructive">订单内容与其哈希不符，不可批准。</p>
          )}
          {/* An order whose content does not match its hash may still be refused. */}
          <Reject title="拒绝该订单" action={action} send={reject} />
          {comparison !== null && (
            <StatefulButton
              {...action.button("approve")}
              disabled={!comparison || action.busy}
              icon={<Fingerprint />}
              onClick={() => comparison && void approve(comparison.hash)}
            >
              用通行密钥批准
            </StatefulButton>
          )}
        </ActionBar>
      )}
    </>
  );
}
