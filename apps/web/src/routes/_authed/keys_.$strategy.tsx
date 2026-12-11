import { Button } from "@sunshine/ui/components/motion/button";
import { Plus } from "@sunshine/ui/icons";
import { Link, createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Badge, STATE_TONE } from "@/components/badge";
import { KeyDialog, SlotTable, slotsOf, useApproved } from "@/components/key-slots";
import { DetailHead } from "@/components/page";
import { Row, Rows } from "@/components/rows";
import type { Manifest } from "@/lib/manifest";
import { getAgentStrategy } from "@/lib/server/console-fns";
import type { AgentStrategy } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { LABEL, stateText } from "@/lib/strategy-state";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/keys_/$strategy")({
  loader: async ({ params }) => ({ found: await getAgentStrategy({ data: params.strategy }) }),
  head,
  component: SlotKeys,
});

const BACK = { to: "/keys", label: "密钥" } as const;

/** One strategy's key slots, reached from its row on the strategies page. */
function SlotKeys() {
  const { found } = Route.useLoaderData();
  const { strategy: id } = Route.useParams();
  const manifest = useApproved(found);
  const [entering, setEntering] = useState<{
    a: AgentStrategy;
    manifest: Manifest;
    slot: string;
  } | null>(null);

  if (!found)
    return (
      <>
        <DetailHead back={BACK} title={id} />
        <p className="text-muted-foreground">没有这个名称的 Agent 策略</p>
      </>
    );
  const s = found.strategy;
  const badge = <Badge tone={STATE_TONE[s.state.state]}>{LABEL[s.state.state]}</Badge>;
  if (s.approvedManifest === null)
    return (
      <>
        <DetailHead back={BACK} title={`${id} 的密钥`} badge={<Badge>未批准</Badge>} />
        <Link to="/approvals" className="text-sm underline">
          审批
        </Link>
      </>
    );
  const slots = manifest ? slotsOf(found, manifest) : [];
  const first = slots.find((k) => k.state !== "已录入") ?? slots[0];
  return (
    <>
      <DetailHead
        back={BACK}
        title={`${id} 的密钥`}
        badge={badge}
        action={
          manifest && first ? (
            <Button onClick={() => setEntering({ a: found, manifest, slot: first.slot })}>
              <Plus />
              录入密钥
            </Button>
          ) : undefined
        }
      />
      {manifest === undefined ? (
        <p className="text-muted-foreground">正在核对策略描述…</p>
      ) : manifest === null ? (
        <p className="text-sm text-destructive">
          已批准的策略描述与引擎给出的哈希不符，不可录入密钥。
        </p>
      ) : (
        <>
          <Rows>
            {stateText(s.state) !== LABEL[s.state.state] && (
              <Row label="状态">{stateText(s.state)}</Row>
            )}
            <Row label="子账户">{manifest.subaccount}</Row>
            <Row label="子账户 UID" mono>
              {manifest.subaccount_uid}
            </Row>
            <Row label="策略描述">
              <Link
                to="/manifest/$hash"
                params={{ hash: s.approvedManifest }}
                className="font-mono underline"
              >
                {shortCode(s.approvedManifest)}
              </Link>
            </Row>
          </Rows>
          <SlotTable
            strategy={id}
            slots={slots}
            onEnter={(slot) => setEntering({ a: found, manifest, slot })}
          />
        </>
      )}
      <KeyDialog open={entering} onClose={() => setEntering(null)} />
    </>
  );
}
