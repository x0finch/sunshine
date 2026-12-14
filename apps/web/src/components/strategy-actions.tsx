import { Button } from "@sunshine/ui/components/motion/button";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Dialog, DialogView } from "@/components/dialog";
import { SignerLine } from "@/components/signer-line";
import { TakeOffView, canTakeOff, holds, sendTakeOff } from "@/components/take-off";
import type { AgentStrategy } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { takingOff } from "@/lib/strategy-lists";
import { useAction } from "@/lib/use-action";

type View = "off" | "sent";

/**
 * A live strategy's own pill on its run page: 下线, off while it holds positions. To move to
 * the other environment the human takes it off and enables again.
 */
export function useStrategyActions(props: {
  a: AgentStrategy | null;
  names: Record<string, string> | null;
}) {
  const { a } = props;
  const router = useRouter();
  const action = useAction();
  const [view, setView] = useState<View | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const close = () => {
    action.dismiss();
    setView(null);
  };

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
      {canTakeOff(a) && (
        <Button
          variant="secondary"
          disabled={action.busy || holds(a) || takingOff(a.strategy)}
          onClick={() => setView("off")}
        >
          {takingOff(a.strategy) ? "下线已发出" : "下线"}
        </Button>
      )}
    </>
  );

  const dialog = a !== null && (
    <Dialog view={view} onClose={close} busy={action.busy}>
      {view === "off" && (
        <TakeOffView
          a={a}
          names={props.names}
          action={action}
          onCancel={close}
          onTakeOff={takeOff}
        />
      )}
      {view === "sent" && (
        <DialogView
          title={`下线 ${a.strategy.name ?? a.strategy.id}`}
          actions={<Button onClick={close}>完成</Button>}
        >
          <SignerLine line={code ?? ""} state="已发送" rows={[]} />
        </DialogView>
      )}
    </Dialog>
  );

  return { pills, dialog };
}
