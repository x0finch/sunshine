import { StatefulButton } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Badge } from "@/components/badge";
import { ActionBar, DetailHead } from "@/components/page";
import { Row, Rows } from "@/components/rows";
import { SignerLine } from "@/components/signer-line";
import { compare, type Comparison } from "@/lib/compare";
import { describe } from "@/lib/describe";
import { getPending, submitApproval } from "@/lib/server/console-fns";
import { passkeyOver, useAction } from "@/lib/use-action";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/approve/$id")({
  loader: ({ params }) => getPending({ data: params.id }),
  head,
  component: Approve,
});

// As the signer's digest writes it: `2026-12-09 09:10:00 UTC`.
const utc = (iso: string) =>
  iso.endsWith("Z") ? `${iso.replace("T", " ").slice(0, -1)} UTC` : iso;

const BACK = { to: "/", label: "审批", here: "订单" } as const;

function Approve() {
  const item = Route.useLoaderData();
  const { id } = Route.useParams();
  const navigate = useNavigate();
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
        await navigate({ to: "/" });
      },
      "connecting",
    );

  const body = item.body as { expires_at: string; env: string; subaccount: string };
  return (
    <>
      <DetailHead
        back={BACK}
        title={describe(item.body)}
        badge={
          comparison === null ? (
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
        <Row label="环境">{body.env}</Row>
        <Row label="子账户">{body.subaccount}</Row>
        <Row label="有效至">{utc(body.expires_at)}</Row>
        <Row label="哈希" mono>
          {id}
        </Row>
      </Rows>
      <ActionBar error={action.error}>
        {comparison === null ? (
          <p className="mr-auto text-sm text-destructive">订单内容与其哈希不符，不可批准。</p>
        ) : (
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
    </>
  );
}
