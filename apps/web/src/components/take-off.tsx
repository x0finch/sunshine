import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { DialogView } from "@/components/dialog";
import { Row, Rows } from "@/components/rows";
import { Subaccount } from "@/components/subaccount";
import { isSource, KIND, readAnyManifest, type AnyManifest } from "@/lib/manifest";
import { buildDisable } from "@/lib/registration";
import { submitRegistration, submitSourceEnable, type Json } from "@/lib/server/console-fns";
import { buildSourceDisable } from "@/lib/source-enable";
import type { AgentStrategy } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { passkeyOver, type Step, type useAction } from "@/lib/use-action";

/** The manifest the strategy list says is approved; the review page checks its hash. */
export const approvedOf = (a: AgentStrategy): AnyManifest | null =>
  a.approved === null ? null : readAnyManifest(a.approved.body);

export const canTakeOff = (a: AgentStrategy) =>
  a.strategy.enabled && a.strategy.approvedManifest !== null;

/**
 * A strategy runs on one environment at a time: to move it, the human takes it off and enables
 * it again. While its host reports a position it stays on, so nothing is left without its
 * strategy.
 */
export const holds = (a: AgentStrategy) => a.strategy.holds === true;

export async function sendTakeOff(
  step: (s: Step) => void,
  a: AgentStrategy,
): Promise<{ id: string }> {
  const manifest = approvedOf(a);
  if (manifest === null) throw new Error("无法读取已上线的策略描述");
  // A data source is taken off by the request that runs it, which the supervisor holds.
  if (isSource(manifest)) {
    const request = await buildSourceDisable(manifest, a.strategy.approvedManifest);
    const assertion = await passkeyOver(step, request.id);
    await submitSourceEnable({
      data: { request: request as unknown as { [key: string]: Json }, assertion },
    });
    return request;
  }
  const registration = await buildDisable(manifest, a.strategy.approvedManifest);
  const assertion = await passkeyOver(step, registration.id);
  await submitRegistration({
    data: { registration: registration as unknown as { [key: string]: Json }, assertion },
  });
  return registration;
}

export function TakeOffView(props: {
  a: AgentStrategy;
  /** The key library page's sub-account names; null when they could not be read. */
  names: Record<string, string> | null;
  action: ReturnType<typeof useAction>;
  onCancel: () => void;
  onTakeOff: (a: AgentStrategy) => Promise<void>;
}) {
  const { a, action } = props;
  const key = `off:${a.strategy.id}`;
  const manifest = approvedOf(a);
  const kind = manifest !== null && isSource(manifest) ? KIND.source : KIND.strategy;
  return (
    <DialogView
      title={`下线 ${a.strategy.name ?? a.strategy.id}`}
      error={action.errorOf(key)}
      actions={
        <>
          <Button variant="ghost" disabled={action.busy} onClick={props.onCancel}>
            取消
          </Button>
          <StatefulButton
            variant="destructive"
            {...action.button(key)}
            icon={<Fingerprint />}
            onClick={() => void props.onTakeOff(a)}
          >
            用通行密钥下线
          </StatefulButton>
        </>
      }
    >
      <Rows narrow>
        {a.strategy.subaccountUid != null && (
          <Row label="子账户">
            <Subaccount uid={a.strategy.subaccountUid} names={props.names} />
          </Row>
        )}
        {a.strategy.approvedManifest !== null && (
          <Row label={`${kind}描述`} mono>
            {shortCode(a.strategy.approvedManifest)}
          </Row>
        )}
      </Rows>
    </DialogView>
  );
}
