import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { Fingerprint } from "@sunshine/ui/icons";
import { useState } from "react";
import { SlotRows } from "@/components/bind-keys";
import { DialogView } from "@/components/dialog";
import { ENV_LABEL, ENVS, type Env } from "@/lib/env";
import { enableSlots, type EnableSlot, type LibraryKey } from "@/lib/library";
import type { Manifest } from "@/lib/manifest";
import type { useAction } from "@/lib/use-action";

/**
 * Putting a version live: the human picks the environment, sees the library keys of that
 * environment shown for each slot, and signs. A slot no key fits keeps the button off and says
 * what is missing. The keys shown are bound in the step that follows (bind-keys.tsx).
 */
export function EnableView(props: {
  manifest: Manifest;
  /** The key library; null when it could not be read. */
  library: LibraryKey[] | null;
  action: ReturnType<typeof useAction>;
  onCancel: () => void;
  /** The env chosen and the keys shown, which the binding step that follows names. */
  onEnable: (env: Env, slots: EnableSlot[]) => Promise<void> | void;
}) {
  const { manifest, action } = props;
  const [env, setEnv] = useState<Env>("demo");
  const slots = props.library === null ? null : enableSlots(manifest, env, props.library);
  const ready = slots !== null && slots.every((s) => s.key !== null);
  return (
    <DialogView
      title={`启用 ${manifest.id}`}
      error={action.errorOf("sign")}
      actions={
        <>
          <Button variant="ghost" disabled={action.busy} onClick={props.onCancel}>
            取消
          </Button>
          <StatefulButton
            {...action.button("sign")}
            disabled={!ready || action.busy}
            icon={<Fingerprint />}
            onClick={() => {
              if (slots !== null) void props.onEnable(env, slots);
            }}
          >
            {env === "live" ? "用通行密钥启用实盘" : "用通行密钥启用"}
          </StatefulButton>
        </>
      }
    >
      <Tabs value={env} onValueChange={(v) => setEnv(v as Env)}>
        <TabsList aria-label="盘别" className="grid w-full grid-cols-2">
          {ENVS.map((e) => (
            <TabsTrigger key={e} value={e} className="w-full">
              {ENV_LABEL[e]}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {slots === null ? (
        <p className="text-sm text-neg">无法读取密钥库</p>
      ) : (
        <SlotRows slots={slots} env={env} />
      )}
    </DialogView>
  );
}
