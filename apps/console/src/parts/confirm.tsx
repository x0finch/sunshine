import type { RequestState } from "@sunshine/shared/views";
import { label } from "@sunshine/shared/machine";
import { useEach } from "@/machine";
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
import { toast } from "@/parts/toast";
import { queries, send, sign, useMe, type Wish } from "@/api";
import { Fingerprint } from "lucide-react";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from "@/glass/glass-dialog";
import { inRange, type Param } from "@sunshine/strategy/package";
import { Button, Input } from "./controls";
import { Filled, type Value } from "./value";
import { Do, useSheet, Why, flows } from "./sheet";

export interface Ask {
  title: string;
  /** What it is and what it will be. */
  change?: readonly [from: string, to: string];
  button: string;
  danger?: boolean;
  wish: Wish;
  /** What is chosen in the question itself: the values there are what is signed. */
  fill?: {
    of: Record<string, Param>;
    values: Record<string, Value>;
    /** What each is now, where it changes something. */
    was?: Record<string, Value>;
    into: (values: Record<string, Value>) => Wish;
  };
  /** A word of the owner's that goes with it, which may be left out. */
  text?: { label: string; into: (said: string) => Wish };
  /** A strategy's own page asks for it. It may ask for one at a time, and not again at once. */
  page?: boolean;
  /** Set here: what was typed into one question is not in the next. */
  nth?: number;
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
/** How long a strategy's page is not listened to after a question was closed: one that asks on and on
 * would leave no way to the page's menu. */
const REST_MS = 3000;
const LOST = ["引擎没有回复", "先别再点，等它恢复后看一下结果"] as const;
const toEngine = (kind: Wish["kind"]) => !ANSWERED_HERE.has(kind);
const Context = createContext<(ask: Ask) => void>(() => {});
/** One and the same at every drawing: a new one would begin to watch only after what changed. */
const paneFlows = (mark: HTMLElement | null) => flows(mark, true);

/** Every action the owner takes goes through this one dialog and its state machine. */
export const useAsk = () => useContext(Context);

/** One question to the owner and what becomes of it, wherever it is drawn: asked, signed with the
 * passkey where it takes one, handed to the engine, answered. */
export function useQuestion() {
  const [ask, setAsk] = useState<Ask | null>(null);
  const { state, send: move, again } = useEach("confirmDialog");
  const [why, setWhy] = useState("");
  const [values, setValues] = useState<Record<string, Value>>({});
  const [said, say] = useState("");
  /** Which question is open: an answer to one that was left does not move the next. */
  const nth = useRef(0);
  const me = useMe();
  const client = useQueryClient();
  const goTo = useNavigate();

  const start = useCallback(
    (a: Ask) => {
      setValues(a.fill?.values ?? {});
      say("");
      nth.current++;
      again();
      setWhy("");
      // A question of its own each time, also when the same is asked again.
      setAsk({ ...a, nth: nth.current });
    },
    [again],
  );
  const drop = useCallback(() => {
    setAsk(null);
    setWhy("");
  }, []);
  /** Takes it back, or leaves it where the answer is on its way or never came. Whether it could:
   * not while the passkey is asked for. */
  const close = (): boolean => {
    const left = state === "undelivered" || move("CANCEL") || move("LEAVE");
    if (left) drop();
    return left;
  };

  /** Does it, and says what came of it. Whether the engine did it. */
  const go = async (a: Ask): Promise<boolean> => {
    if (!me || !move("CONFIRM")) return false;
    const mine = nth.current;
    const answered = (event: string) => nth.current === mine && move(event);
    setWhy("");
    let signed: Awaited<ReturnType<typeof sign>>;
    try {
      const typed = a.text?.into(said.trim());
      const wish = typed ?? (a.fill ? a.fill.into(values) : a.wish);
      signed = await sign(wish, me);
    } catch {
      move("SIGN_FAILED");
      setWhy("没有通过通行密钥验证，什么都没改");
      return false;
    }
    move("SIGNED");
    try {
      const r = await send(signed);
      if (r.state === "expired") {
        if (answered("EXPIRED")) setWhy(LOST.join("。"));
        else toast.error(LOST[0], { description: `${a.title.replace(/？$/, "")}。${LOST[1]}` });
        return false;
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
      return r.state === "applied";
    } catch (e) {
      if (answered("RECEIVED")) setAsk(null);
      toast.error((e as Error).message);
      return false;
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

  const fits = Object.entries(ask?.fill?.of ?? {}).every(([k, p]) => inRange(p, values[k]));
  const set = (name: string, v: Value) => setValues((all) => ({ ...all, [name]: v }));
  return { ask, state, why, values, set, fits, said, say, start, drop, close, go };
}

type Question = ReturnType<typeof useQuestion>;
const busy = (q: Question) => q.state === "signing" || q.state === "sending";

/** The owner's own word to a question, where it takes one. */
const Says = ({ q }: { q: Question }) =>
  q.ask?.text ? (
    <Input
      id="said"
      aria-label={q.ask.text.label}
      placeholder={q.ask.text.label}
      value={q.said}
      onValueChange={q.say}
      disabled={q.state !== "asking"}
    />
  ) : null;

/** A question as a page of a sheet: what it asks, what is filled in, and what to do. */
export function useQuestionPage(q: Question) {
  const offline = useQuery(queries.board).data?.link.state === "offline";
  const it = q.ask;
  if (it === null) return null;
  const passkey = needsPasskey(it.wish.kind);
  return {
    title: it.title,
    children: (
      <div className="flex flex-col gap-3">
        {it.change && (
          <p className="text-muted-foreground tabular-nums">
            {it.change[0]} → {it.change[1]}
          </p>
        )}
        {it.fill && (
          <div key={it.nth} className="-mx-5">
            {Object.entries(it.fill.of).map(([name, p]) => (
              <Filled
                key={name}
                p={p}
                was={it.fill!.was?.[name]}
                value={q.values[name] ?? ""}
                set={(v) => q.set(name, v)}
                disabled={q.state !== "asking"}
              />
            ))}
          </div>
        )}
        <Says q={q} />
        <Said q={q} />
        {offline && toEngine(it.wish.kind) && q.state !== "undelivered" && (
          <p role="status" className="text-sm text-warning">
            {it.wish.kind === "stop"
              ? "引擎离线。它一恢复就会停住"
              : `引擎离线。${REQUEST_SECONDS / 60} 分钟内恢复就生效，否则作废`}
          </p>
        )}
      </div>
    ),
    foot:
      q.state === "undelivered" ? (
        <Do onClick={q.drop}>知道了</Do>
      ) : (
        <>
          <Do
            danger={it.danger}
            signs={passkey}
            disabled={q.state !== "asking" || !q.fits}
            onClick={() => void q.go(it)}
          >
            {q.state === "asking" || !(passkey || q.state === "sending")
              ? it.button
              : label("confirmDialog", q.state)}
          </Do>
          {q.state === "sending" && (
            <Do second onClick={() => void q.close()}>
              不等了
            </Do>
          )}
        </>
      ),
  };
}
/** What became of a question that was asked where it was chosen: how far it is, or why it failed. */
export function Said({ q }: { q: Question }) {
  if (q.why) return <Why>{q.why}</Why>;
  if (!q.ask?.asked || !busy(q)) return null;
  const { change } = q.ask;
  return (
    <p role="status" className="text-sm text-muted-foreground tabular-nums">
      {label("confirmDialog", q.state)}
      {change && `：${change[0]} → ${change[1]}`}
    </p>
  );
}
/** Whether one asked where it was chosen is on its way: nothing else is chosen meanwhile. */
export const isAsking = (q: Question): boolean => !!q.ask?.asked && busy(q);

export function Confirms({ children }: { children: ReactNode }) {
  const question = useQuestion();
  const { ask, state, why, values, start, drop, close, go } = question;
  const closed = useRef(0);
  const shown = useRef(false);
  const open = useCallback(
    (a: Ask) => {
      if (a.page && (shown.current || Date.now() - closed.current < REST_MS)) return;
      start(a);
    },
    [start],
  );
  useEffect(() => {
    if (shown.current && !ask) closed.current = Date.now();
    shown.current = ask !== null;
  }, [ask]);

  const offline = useQuery(queries.board).data?.link.state === "offline";
  // Going away it still says what it said.
  const [said, say] = useState<Ask | null>(null);
  if (ask && said !== ask) say(ask);
  const it = ask ?? said;
  const { fits } = question;
  const passkey = it !== null && needsPasskey(it.wish.kind);
  const sheet = useSheet({
    asked: ask !== null,
    mayClose: true,
    tellPage: () => void close(),
  });
  return (
    <Context value={open}>
      {children}
      <GlassDialog
        open={sheet.open}
        onOpenChange={(o) => !o && sheet.putAway()}
        onOpenChangeComplete={(o) => !o && sheet.down()}
      >
        <GlassDialogContent className="w-[min(20rem,calc(100%-2rem))]!">
          {/* Why it failed comes and goes under the question: the pane is led to its new height. */}
          <i hidden ref={paneFlows} />
          <GlassDialogTitle>{it?.title ?? ""}</GlassDialogTitle>
          {it?.change && (
            <GlassDialogDescription className="tabular-nums">
              {it.change[0]} → {it.change[1]}
            </GlassDialogDescription>
          )}
          {it && (
            <>
              {it.fill && (
                <div key={it.nth} className="-mx-1 pb-1">
                  {Object.entries(it.fill.of).map(([name, p]) => (
                    <Filled
                      key={name}
                      p={p}
                      was={it.fill!.was?.[name]}
                      value={values[name] ?? ""}
                      set={(v) => question.set(name, v)}
                      disabled={state !== "asking"}
                    />
                  ))}
                </div>
              )}
              {it.text && (
                <div className="pb-3">
                  <Says q={question} />
                </div>
              )}
              {why && <Why>{why}</Why>}
              {offline && toEngine(it.wish.kind) && state !== "undelivered" && (
                <p role="status" className="px-4 pb-1 text-center text-sm text-warning">
                  {it.wish.kind === "stop"
                    ? "引擎离线。它一恢复就会停住"
                    : `引擎离线。${REQUEST_SECONDS / 60} 分钟内恢复就生效，否则作废`}
                </p>
              )}
              <GlassDialogFooter>
                {state === "undelivered" ? (
                  <Button onClick={drop} size="lg" className="flex-1">
                    知道了
                  </Button>
                ) : (
                  <>
                    <Button
                      variant="secondary"
                      size="lg"
                      className="flex-1"
                      disabled={state === "signing"}
                      onClick={() => void close()}
                    >
                      {state === "sending" ? "不等了" : "取消"}
                    </Button>
                    <Button
                      variant={it.danger ? "destructive" : "default"}
                      size="lg"
                      className="flex-1"
                      {...(passkey && { icon: <Fingerprint />, iconPosition: "start" })}
                      disabled={state !== "asking" || !fits}
                      onClick={() => void go(it)}
                    >
                      {state === "asking"
                        ? it.button
                        : passkey || state === "sending"
                          ? label("confirmDialog", state)
                          : it.button}
                    </Button>
                  </>
                )}
              </GlassDialogFooter>
            </>
          )}
        </GlassDialogContent>
      </GlassDialog>
    </Context>
  );
}
