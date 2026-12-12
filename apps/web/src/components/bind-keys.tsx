import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { EnvBadge } from "@/components/badge";
import { DialogView } from "@/components/dialog";
import { Row, Rows } from "@/components/rows";
import type { Env } from "@/lib/env";
import { buildKeyBinding, keyName, type EnableSlot } from "@/lib/library";
import type { Manifest } from "@/lib/manifest";
import { submitKeyBinding, type Json } from "@/lib/server/console-fns";
import { passkeyOver, type Step, type useAction } from "@/lib/use-action";

/** Each slot with the library key shown for it, or what is missing in the loss colour. */
export function SlotRows(props: { slots: EnableSlot[]; env: Env }) {
  return (
    <Rows narrow>
      {props.slots.map((s) => (
        <Row key={s.slot} label={s.label}>
          {s.key === null ? (
            <span className="block text-right text-neg">{s.missing}</span>
          ) : (
            <span className="flex min-w-0 items-center justify-end gap-2">
              <span className="truncate">{keyName(s.key)}</span>
              <EnvBadge env={props.env} />
            </span>
          )}
        </Row>
      ))}
    </Rows>
  );
}

/**
 * Binds exactly the keys `slots` shows to the manifest's slots. The holders check each key
 * again, its environment against the strategy's included.
 */
export async function sendBinding(
  step: (s: Step) => void,
  manifest: Manifest,
  slots: EnableSlot[],
) {
  const binding = await buildKeyBinding(manifest, slots);
  const assertion = await passkeyOver(step, binding.id);
  await submitKeyBinding({
    data: { request: binding as unknown as { [key: string]: Json }, assertion },
  });
}

export function BindView(props: {
  manifest: Manifest;
  env: Env;
  slots: EnableSlot[];
  action: ReturnType<typeof useAction>;
  onCancel: () => void;
  onBind: () => Promise<void> | void;
}) {
  const { action } = props;
  const ready = props.slots.every((s) => s.key !== null);
  return (
    <DialogView
      title={`绑定密钥 ${props.manifest.id}`}
      badge={<EnvBadge env={props.env} />}
      error={action.errorOf("bind")}
      actions={
        <>
          <Button variant="ghost" disabled={action.busy} onClick={props.onCancel}>
            取消
          </Button>
          <StatefulButton
            {...action.button("bind")}
            disabled={!ready || action.busy}
            icon={<Fingerprint />}
            onClick={() => void props.onBind()}
          >
            用通行密钥绑定密钥
          </StatefulButton>
        </>
      }
    >
      <SlotRows slots={props.slots} env={props.env} />
    </DialogView>
  );
}
