import { cn } from "@sunshine/ui/lib/utils";
import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { useState } from "react";
import { Dialog, DialogView } from "@/components/dialog";
import { Field } from "@/components/field";
import { Row } from "@/components/rows";
import type { useAction } from "@/lib/use-action";

const KEY = "reject";

/** When the human rejected something, as the pages show it: `2026-12-09 09:10:00 UTC`. */
const clock = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

/**
 * 拒绝 on a review page, beside the passkey button: it asks again, with an optional reason the
 * agent can read, before anything is sent. It shares the page's one action at a time.
 */
export function Reject(props: {
  title: string;
  action: ReturnType<typeof useAction>;
  disabled?: boolean;
  className?: string;
  size?: "md" | "lg";
  send: (reason: string) => Promise<void>;
}) {
  const { action } = props;
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const close = () => {
    action.dismiss();
    setOpen(false);
  };
  const reject = () =>
    action.run(
      KEY,
      async () => {
        await props.send(reason.trim());
        setOpen(false);
        setReason("");
      },
      "sending",
    );

  return (
    <>
      <Button
        variant="secondary"
        size={props.size}
        className={cn("text-destructive", props.className)}
        disabled={action.busy || props.disabled}
        onClick={() => setOpen(true)}
      >
        拒绝
      </Button>
      <Dialog view={open ? KEY : null} onClose={close} busy={action.busy}>
        {open && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void reject();
            }}
          >
            <DialogView
              title={props.title}
              error={action.errorOf(KEY)}
              actions={
                <>
                  <Button type="button" variant="ghost" disabled={action.busy} onClick={close}>
                    取消
                  </Button>
                  <StatefulButton type="submit" variant="destructive" {...action.button(KEY)}>
                    拒绝
                  </StatefulButton>
                </>
              }
            >
              <Field
                label="原因"
                value={reason}
                onChange={setReason}
                placeholder="选填"
                maxLength={500}
              />
            </DialogView>
          </form>
        )}
      </Dialog>
    </>
  );
}

/** A rejected thing's rows on its review page: when, and the reason when one was given. */
export function RejectedRows(props: { rejected: { at: string; reason: string | null } }) {
  return (
    <>
      <Row label="拒绝时间">{clock(props.rejected.at)}</Row>
      {props.rejected.reason !== null && <Row label="拒绝原因">{props.rejected.reason}</Row>}
    </>
  );
}
