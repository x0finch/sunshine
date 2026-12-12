import { Button } from "@sunshine/ui/components/motion/button";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { BindView, sendBinding } from "@/components/bind-keys";
import { Dialog, DialogView } from "@/components/dialog";
import { SignerLine } from "@/components/signer-line";
import { TakeOffView, approvedOf, canTakeOff, holds, sendTakeOff } from "@/components/take-off";
import type { Env } from "@/lib/env";
import { enableSlots, unbound, type LibraryKey } from "@/lib/library";
import type { AgentStrategy } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { useAction } from "@/lib/use-action";

type View = "bind" | "off" | "sent";

/**
 * A live strategy's own pills on its run page: 绑定密钥 while a slot of its manifest has no
 * library key (the enable dialog was closed before its binding step), and 下线, off while it
 * holds positions. To move to the other environment the human takes it off and enables again.
 */
export function useStrategyActions(props: {
  a: AgentStrategy | null;
  env: Env;
  library: LibraryKey[] | null;
}) {
  const { a, library } = props;
  const router = useRouter();
  const action = useAction();
  const [view, setView] = useState<View | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const manifest = a === null ? null : approvedOf(a);
  const slots =
    manifest === null || library === null ? null : enableSlots(manifest, props.env, library);
  const offerBind =
    a !== null &&
    manifest !== null &&
    library !== null &&
    a.strategy.enabled &&
    unbound(manifest, library);
  const close = () => setView(null);

  const bind = () =>
    action.run(
      "bind",
      async (step) => {
        if (manifest === null || slots === null) return;
        await sendBinding(step, manifest, slots);
        close();
        await router.invalidate();
      },
      "connecting",
    );

  const takeOff = (s: AgentStrategy) =>
    action.run(
      `off:${s.strategy.id}`,
      async (step) => {
        const registration = await sendTakeOff(step, s);
        setCode(shortCode(registration.id));
        setView("sent");
        await router.invalidate();
      },
      "connecting",
    );

  const pills = a !== null && (
    <>
      {offerBind && (
        <Button variant="secondary" disabled={action.busy} onClick={() => setView("bind")}>
          绑定密钥
        </Button>
      )}
      {canTakeOff(a) && (
        <Button
          variant="secondary"
          disabled={action.busy || holds(a)}
          onClick={() => setView("off")}
        >
          下线
        </Button>
      )}
    </>
  );

  const dialog = a !== null && (
    <Dialog view={view} onClose={close} busy={action.busy}>
      {view === "bind" && manifest !== null && slots !== null && (
        <BindView
          manifest={manifest}
          env={props.env}
          slots={slots}
          action={action}
          onCancel={close}
          onBind={bind}
        />
      )}
      {view === "off" && <TakeOffView a={a} action={action} onCancel={close} onTakeOff={takeOff} />}
      {view === "sent" && (
        <DialogView title={`下线 ${a.strategy.id}`} actions={<Button onClick={close}>完成</Button>}>
          <SignerLine line={code ?? ""} state="已发送" rows={[]} />
        </DialogView>
      )}
    </Dialog>
  );

  return { pills, dialog };
}
