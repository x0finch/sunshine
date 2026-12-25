import type { RequestState } from "@sunshine/shared/views";
import { initial, label, step } from "@sunshine/shared/machine";
import { ANSWERED_HERE, needsPasskey, REQUEST_SECONDS } from "@sunshine/shared/requests";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { queries, send, sign, useMe, type Wish } from "@/api";
import { Do, Sheet, Why } from "./sheet";

export interface Ask {
  title: string;
  /** What it is and what it will be. */
  change?: readonly [from: string, to: string];
  button: string;
  danger?: boolean;
  wish: Wish;
  /** Said once the engine has done it. */
  done: string;
  then?: (r: RequestState) => void;
  /** The page asked already and showed what will happen: this only does it and says what came of it. */
  asked?: boolean;
}
/** Stopping asks once, since a second tap on the menu's button lands on it, and takes no passkey;
 * lifting it does. */
export const STOP: Ask = {
  title: "紧急停止？",
  button: "停止",
  danger: true,
  wish: { kind: "stop", target: "engine" },
  done: "引擎已紧急停止",
};
export const LIFT: Ask = {
  title: "解除紧急停止？",
  button: "解除",
  wish: { kind: "lift", target: "engine" },
  done: "引擎已解除紧急停止",
};
const LOST = ["引擎没有回复", "先别再点，等它恢复后看一下结果"] as const;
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
    // A question of its own each time, also when the same is asked again.
    setAsk({ ...a });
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
      const r = await send(signed);
      if (r.state === "expired") {
        if (answered("EXPIRED")) setWhy(LOST.join("。"));
        else toast.error(LOST[0], { description: `${a.title.replace(/？$/, "")}。${LOST[1]}` });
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

  // Asked on the page itself, it starts as it opens; put off or failed, it can be asked again here.
  const started = useRef<Ask | null>(null);
  useEffect(() => {
    if (!ask?.asked || started.current === ask) return;
    started.current = ask;
    void go(ask);
  });

  const offline = useQuery(queries.board).data?.link.state === "offline";
  const passkey = ask !== null && needsPasskey(ask.wish.kind);
  return (
    <Context value={open}>
      {children}
      <Sheet
        open={ask !== null}
        onClose={() => (state === "undelivered" ? setAsk(null) : close())}
        title={ask?.title ?? ""}
        foot={
          ask && (
            <>
              {why && <Why>{why}</Why>}
              {offline && toEngine(ask.wish.kind) && state !== "undelivered" && (
                <p role="status" className="px-4 pb-1 text-center text-sm text-warning">
                  {ask.wish.kind === "stop"
                    ? "引擎离线。它一恢复就会停住"
                    : `引擎离线。${REQUEST_SECONDS / 60} 分钟内恢复就生效，否则作废`}
                </p>
              )}
              {state === "undelivered" ? (
                <Do onClick={() => setAsk(null)}>知道了</Do>
              ) : (
                <>
                  <Do
                    signs={passkey}
                    danger={ask.danger}
                    disabled={state !== "asking"}
                    onClick={() => void go(ask)}
                  >
                    {state === "asking"
                      ? ask.button
                      : passkey || state === "sending"
                        ? label("confirm_dialog", state)
                        : ask.button}
                  </Do>
                  <Do second disabled={state === "signing"} onClick={close}>
                    {state === "sending" ? "不等了" : "取消"}
                  </Do>
                </>
              )}
            </>
          )
        }
      >
        {ask?.change && (
          <p className="text-xl font-medium text-title tabular-nums">
            <span className="text-dim">{ask.change[0]} →</span> {ask.change[1]}
          </p>
        )}
      </Sheet>
    </Context>
  );
}
