import { Button } from "@sunshine/kit/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sunshine/kit/dialog";
import type { RequestState } from "@sunshine/shared/views";
import { initial, label, step } from "@sunshine/shared/machine";
import { needsPasskey } from "@sunshine/shared/requests";
import { useQueryClient } from "@tanstack/react-query";
import { Fingerprint } from "lucide-react";
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { send, sign, useMe, type Wish } from "@/api";

export interface Ask {
  title: string;
  text?: string;
  button: string;
  danger?: boolean;
  wish: Wish;
  /** Said once the engine has done it. */
  done: string;
  then?: (r: RequestState) => void;
}
const Context = createContext<(ask: Ask) => void>(() => {});
/** Every action the owner takes goes through this one dialog and its state machine. */
export const useAsk = () => useContext(Context);

export function Confirms({ children }: { children: ReactNode }) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [state, setState] = useState(() => initial("confirm_dialog"));
  const [why, setWhy] = useState("");
  const now = useRef(state);
  const me = useMe();
  const client = useQueryClient();

  const move = useCallback((event: string) => {
    const next = step("confirm_dialog", now.current, event);
    if (next === null) return false;
    now.current = next.state;
    setState(next.state);
    return true;
  }, []);
  const open = useCallback((a: Ask) => {
    now.current = initial("confirm_dialog");
    setState(now.current);
    setWhy("");
    setAsk(a);
  }, []);
  const close = () => move("CANCEL") && setAsk(null);

  const go = async (a: Ask) => {
    if (!me || !move("CONFIRM")) return;
    setWhy("");
    let signed: Awaited<ReturnType<typeof sign>>;
    try {
      signed = await sign(a.wish, me);
    } catch {
      move("SIGN_FAILED");
      setWhy("没有通过通行密钥验证，什么都没改");
      return;
    }
    move("SIGNED");
    try {
      const r = await send(signed, () => {});
      if (r.state === "expired") {
        move("EXPIRED");
        setWhy("没有收到引擎的回复。先别再点，等引擎恢复后看一下结果");
        return;
      }
      move("RECEIVED");
      setAsk(null);
      if (r.state === "applied") {
        toast.success(a.done);
        a.then?.(r);
      } else toast.error(r.answer);
    } catch (e) {
      move("RECEIVED");
      setAsk(null);
      toast.error((e as Error).message);
    } finally {
      await client.invalidateQueries();
    }
  };

  const passkey = ask !== null && needsPasskey(ask.wish.kind);
  return (
    <Context value={open}>
      {children}
      <Dialog
        open={ask !== null}
        onOpenChange={(o) => !o && (state === "undelivered" ? setAsk(null) : close())}
      >
        {ask && (
          <DialogContent showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{ask.title}</DialogTitle>
              {ask.text && <DialogDescription>{ask.text}</DialogDescription>}
            </DialogHeader>
            {why && (
              <p role="alert" className="text-sm text-warning">
                {why}
              </p>
            )}
            <DialogFooter>
              {state === "undelivered" ? (
                <Button onClick={() => setAsk(null)}>知道了</Button>
              ) : (
                <>
                  <Button variant="outline" disabled={state !== "asking"} onClick={close}>
                    取消
                  </Button>
                  <Button
                    variant={ask.danger ? "destructive" : "default"}
                    disabled={state !== "asking"}
                    onClick={() => void go(ask)}
                  >
                    {passkey && <Fingerprint data-icon="inline-start" />}
                    {state === "asking"
                      ? ask.button
                      : passkey || state === "sending"
                        ? label("confirm_dialog", state)
                        : ask.button}
                  </Button>
                </>
              )}
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </Context>
  );
}
