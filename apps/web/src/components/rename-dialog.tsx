import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Dialog, DialogView } from "@/components/dialog";
import { Field } from "@/components/field";
import { useAction } from "@/lib/use-action";

/**
 * A label on this console only (a key, a sub-account): no passkey, nothing leaves the console.
 * An empty name takes the name away.
 */
export function RenameDialog(props: {
  /** What is renamed, as the title names it; null while closed. */
  title: string | null;
  initial: string;
  onClose: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  return (
    <Dialog view={props.title} onClose={props.onClose}>
      {props.title !== null && (
        <RenameView
          key={props.title}
          title={props.title}
          initial={props.initial}
          onClose={props.onClose}
          onSave={props.onSave}
        />
      )}
    </Dialog>
  );
}

function RenameView(props: {
  title: string;
  initial: string;
  onClose: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  const router = useRouter();
  const action = useAction();
  const [name, setName] = useState(props.initial);
  const save = () =>
    action.run(
      "rename",
      async () => {
        await props.onSave(name.trim());
        props.onClose();
        await router.invalidate();
      },
      "sending",
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <DialogView
        title={props.title}
        error={action.error}
        actions={
          <>
            <Button type="button" variant="ghost" disabled={action.busy} onClick={props.onClose}>
              取消
            </Button>
            <StatefulButton type="submit" {...action.button("rename")}>
              保存
            </StatefulButton>
          </>
        }
      >
        <Field label="名称" value={name} onChange={setName} maxLength={64} autoComplete="off" />
      </DialogView>
    </form>
  );
}
