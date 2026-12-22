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
import { ANSWERED_HERE, needsPasskey, REQUEST_SECONDS } from "@sunshine/shared/requests";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Fingerprint } from "lucide-react";
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { queries, send, sign, useMe, type Wish } from "@/api";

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
export const LIFT: Ask = {
  title: "解除紧急停止？",
  text: "之后签名的订单会照常发送。",
  button: "解除",
  wish: { kind: "lift", target: "engine" },
  done: "已解除紧急停止",
};
const LOST = "没有收到引擎的回复。先别再点，等引擎恢复后看一下结果";
const toEngine = (kind: Wish["kind"]) => !ANSWERED_HERE.has(kind);
const Context = createContext<(ask: Ask) => void>(() => {});
/** Every action the owner takes goes through this one dialog and its state machine. */
export const useAsk = () => useContext(Context);

export function Confirms({ children }: { children: ReactNode }) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [state, setState] = useState(() => initial("confirm_dialog"));
  const [why, setWhy] = useState("");
  const now = useRef(state);
  /** Which question is open: an answer to one that was left does not move the next. */
  const nth = useRef(0);
  const me = useMe();
  const client = useQueryClient();
  const goTo = useNavigate();

  const move = useCallback((event: string) => {
    const next = step("confirm_dialog", now.current, event);
    if (next === null) return false;
    now.current = next.state;
    setState(next.state);
    return true;
  }, []);
  const open = useCallback((a: Ask) => {
    nth.current++;
    now.current = initial("confirm_dialog");
    setState(now.current);
    setWhy("");
    setAsk(a);
  }, []);
  const close = () => (move("CANCEL") || move("LEAVE")) && setAsk(null);

  const go = async (a: Ask) => {
    if (!me || !move("CONFIRM")) return;
    const mine = nth.current;
    const answered = (event: string) => nth.current === mine && move(event);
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
        if (answered("EXPIRED")) setWhy(LOST);
        else toast.error(`${a.title.replace(/？$/, "")}：${LOST}`);
        return;
      }
      if (answered("RECEIVED")) setAsk(null);
      if (r.state === "applied") {
        // What came of it says more than that it was taken; an order it led to is one tap away.
        const order = /#(\d+)/.exec(r.answer)?.[1];
        toast.success(r.answer || a.done, {
          ...(order && {
            duration: 15_000,
            action: { label: "去看", onClick: () => void goTo({ to: `/orders/${order}` }) },
          }),
        });
        a.then?.(r);
      } else toast.error(r.answer);
    } catch (e) {
      if (answered("RECEIVED")) setAsk(null);
      toast.error((e as Error).message);
    } finally {
      await client.invalidateQueries();
    }
  };

  const offline = useQuery(queries.board).data?.link.state === "offline";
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
            {offline && toEngine(ask.wish.kind) && state !== "undelivered" && (
              <p role="status" className="text-sm text-warning">
                {ask.wish.kind === "stop"
                  ? "引擎离线。它一恢复就会停住"
                  : `引擎离线。${REQUEST_SECONDS / 60} 分钟内恢复就生效，否则作废`}
              </p>
            )}
            <DialogFooter>
              {state === "undelivered" ? (
                <Button onClick={() => setAsk(null)}>知道了</Button>
              ) : (
                <>
                  <Button variant="outline" disabled={state === "signing"} onClick={close}>
                    {state === "sending" ? "不等了" : "取消"}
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
