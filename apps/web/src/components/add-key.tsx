import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { Fingerprint } from "@sunshine/ui/icons";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Dialog, DialogView } from "@/components/dialog";
import { Field } from "@/components/field";
import { EMPTY, KeyFields, complete } from "@/components/key-fields";
import type { ApiKey, Role } from "@/lib/key-intake";
import { buildLibraryAdd } from "@/lib/library";
import { ACCESS } from "@/lib/manifest";
import { intakeKeys, submitLibraryKey, type Json } from "@/lib/server/console-fns";
import { passkeyOver, useAction } from "@/lib/use-action";

const ROLES: readonly Role[] = ["read", "trade"];

/**
 * One key into the library. The human chooses read-only or trade, which names the one holder
 * it is sealed to here, in the browser; its environment is not chosen: the holder finds it.
 */
export function AddKeyDialog(props: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const action = useAction();
  const [role, setRole] = useState<Role>("read");
  const [name, setName] = useState("");
  const [key, setKey] = useState<ApiKey>(EMPTY);

  const close = () => {
    setKey(EMPTY);
    setName("");
    action.dismiss();
    props.onClose();
  };
  const ready = complete(key);

  const send = () =>
    action.run(
      "add",
      async (step) => {
        const request = await buildLibraryAdd(role, key, await intakeKeys());
        const assertion = await passkeyOver(step, request.id);
        await submitLibraryKey({
          data: {
            request: request as unknown as { [key: string]: Json },
            assertion,
            name: name.trim(),
          },
        });
        close();
        await router.invalidate();
      },
      "connecting",
    );

  return (
    <Dialog view={props.open ? "add" : null} onClose={close} busy={action.busy}>
      {props.open && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <DialogView
            title="添加密钥"
            error={action.error}
            actions={
              <>
                <Button type="button" variant="ghost" disabled={action.busy} onClick={close}>
                  取消
                </Button>
                <StatefulButton
                  type="submit"
                  {...action.button("add")}
                  disabled={!ready || action.busy}
                  icon={<Fingerprint />}
                >
                  用通行密钥保存
                </StatefulButton>
              </>
            }
          >
            <Tabs value={role} onValueChange={(v) => setRole(v as Role)}>
              <TabsList aria-label="权限" className="grid w-full grid-cols-2">
                {ROLES.map((r) => (
                  <TabsTrigger key={r} value={r} className="w-full">
                    {ACCESS[r]}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <div className="flex flex-col gap-4">
              <Field
                label="名称（可选）"
                value={name}
                onChange={setName}
                maxLength={64}
                autoComplete="off"
              />
              <KeyFields title="密钥" value={key} onChange={setKey} />
            </div>
          </DialogView>
        </form>
      )}
    </Dialog>
  );
}
