import {
  GlassAccordion,
  GlassAccordionContent,
  GlassAccordionItem,
  GlassAccordionTrigger,
} from "@/glass/glass-accordion";
import { hashOf, hex } from "@sunshine/shared/bytes";
import { exchangeName, headOf, priceOf, signerOf, summaryOf } from "@sunshine/capabilities/sign";
import { initial, label, step } from "@sunshine/shared/machine";
import type { OrderRecord } from "@sunshine/shared/records";
import {
  challengeText,
  REQUEST_SECONDS,
  type Envelope,
  type Locked,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import type { OrderPage } from "@sunshine/shared/views";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "@/parts/toast";
import { ApiError, clockAhead, lockedKey, readOrder, send, useMe } from "@/api";
import { GlassSlideToConfirm } from "@/glass/glass-slide-to-confirm";
import { Do, Sheet, Why } from "@/parts/sheet";
import { ESTIMATED, left, UNCHECKED } from "@/words";
import { seal } from "@sunshine/shared/seal";
import { alone } from "./alone";
import { open as unlock, touch, whyUnsigned, wipe } from "./vault";

const TOO_LATE = "这张单快过期了，不能再签名";

/** The slide is at its end before the finger has left it, and a browser asks for a passkey only once
 * it has: https://html.spec.whatwg.org/multipage/interaction.html#activation-triggering-input-event */
const lifted = () =>
  new Promise<void>((done) => {
    const go = new AbortController();
    const end = () => (go.abort(), done());
    for (const e of ["pointerup", "pointercancel"])
      addEventListener(e, end, { capture: true, signal: go.signal });
  });

/** How long it says that the order was handed over, before it closes. */
const SAID = 1000;

const PANEL = "rounded-[1.375rem] bg-title/6";
const LINE = "flex min-h-11 items-center justify-between gap-6 px-4 py-2";
const Line = (p: { name: string; children: ReactNode }) => (
  <div className={LINE}>
    <dt className="shrink-0 text-muted-foreground">{p.name}</dt>
    <dd className="min-w-0 text-right wrap-anywhere tabular-nums">{p.children}</dd>
  </div>
);
const Head = (p: { children: ReactNode }) => (
  <h3 className="px-4 pt-5 pb-2 text-[0.8125rem] text-dim">{p.children}</h3>
);

/** What stands in the way of a signature now, in the order a person should hear it. */
function whyNot(p: OrderPage, submitting: boolean): string {
  const away = p.link === "offline";
  if (submitting) return away ? "引擎离线，结果还不清楚。它恢复后会自己查询，不要再签" : "";
  if (p.signed) return "已签名，引擎还没有回复。结果出来前不要再签";
  if (away) return "引擎离线，恢复后才能签名";
  if (p.engine?.stop === "stopped") return "紧急停止中，解除后才能签名";
  return "";
}

/** The states in which the order is shown and waits for the owner. */
const SHOWN = ["ready", "held"];

/** Seconds a signature on it lasts: that much time it must have left. */
const secondsOf = (capability: string): number => signerOf(capability)?.signatureSeconds ?? 0;

/** Signs one order. What it says is read here, out of the very request that is signed. The trade
 * key is opened here, for as long as the signing takes. */
export function SignOrder({ id, onClose }: { id: string; onClose: () => void }) {
  const me = useMe();
  const client = useQueryClient();
  const [state, setState] = useState(() => initial("signing_page"));
  useLayoutEffect(alone, []);
  const [page, setPage] = useState<{ order: OrderRecord; engine: string } | null>(null);
  const [key, setKey] = useState<Locked | null>(null);
  const [why, setWhy] = useState("");
  /** Why it cannot be signed just now, though it may be again soon. */
  const [blocked, setBlocked] = useState("");
  const [ahead, setAhead] = useState(0);
  /** The very request is shown when asked for. */
  const [whole, setWhole] = useState(false);
  const request = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (whole) request.current?.scrollIntoView({ block: "nearest" });
  }, [whole]);
  /** A button instead of the slide, for who tapped it. */
  const [tapped, setTapped] = useState(false);
  /** The finger on the slide, where it came down, and when it leaves. */
  const pressed = useRef<{ x: number; until: Promise<void> } | null>(null);
  const now = useRef(state);
  const [, tick] = useState(0);

  const move = useCallback((event: string) => {
    const next = step("signing_page", now.current, event);
    if (next === null) return false;
    now.current = next.state;
    setState(next.state);
    return true;
  }, []);

  const load = useCallback(async () => {
    try {
      const off = await clockAhead();
      setAhead(off);
      const r = await readOrder(id);
      const { order } = r;
      const held = whyNot(r, now.current === "submitting");
      setBlocked(held);
      if (now.current === "submitting") return;
      // The order being read stays as it is: only whether it can still be signed is news.
      setPage((p) => ({
        order: SHOWN.includes(now.current) && p ? p.order : order,
        engine: r.seal_key,
      }));
      const open = ["waiting", "resign"].includes(order.state);
      if (open) setKey(await lockedKey(order.shown.key));
      const time =
        Date.parse(order.shown.expires_at) - Date.now() - off >
        secondsOf(order.shown.capability) * 1000;
      if (open && time) move("SIGNABLE");
      // One handed over meanwhile is no news to who signed it.
      else if (move("NOT_SIGNABLE"))
        setWhy(open ? TOO_LATE : `这张单${label("order", order.state)}，不能再签名`);
      move(held ? "HELD" : "FREED");
    } catch (e) {
      setBlocked(e instanceof ApiError ? e.message : "读不出来，正在重试");
      move("LOAD_FAILED");
      move("HELD");
    }
  }, [id, move]);
  useEffect(() => {
    // It sets state only once the server has answered.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
    const reads = ["loading", ...SHOWN, "submitting"];
    const t = setInterval(() => reads.includes(now.current) && void load(), 3000);
    return () => clearInterval(t);
  }, [load]);
  const o = page?.order;
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (state !== "done") return;
    const t = setTimeout(() => close.current(), SAID);
    return () => clearTimeout(t);
  }, [state]);
  useEffect(() => {
    const t = setInterval(() => {
      tick((n) => n + 1);
      const s = o?.shown;
      if (s && Date.parse(s.expires_at) - Date.now() - ahead <= secondsOf(s.capability) * 1000)
        if (move("NOT_SIGNABLE")) setWhy(TOO_LATE);
    }, 1000);
    return () => clearInterval(t);
  }, [o, ahead, move]);

  const summary = o ? summaryOf(o.shown) : null;
  const sign = async () => {
    if (!page || !key || !me) return;
    const { shown } = page.order;
    const exchange = signerOf(shown.capability);
    if (exchange === null || summary === null || !move("CONFIRM")) return;
    setWhy("");
    const content = await hashOf(shown);
    // The exchange's 30 seconds start here; the engine's clock and this one were just compared.
    const at = new Date(Date.now() + ahead);
    const request: OwnerRequest = {
      id: crypto.randomUUID(),
      kind: "sign_order",
      target: id,
      hash: hex(content),
      signed_at: at.toISOString(),
      expires_at: new Date(at.getTime() + REQUEST_SECONDS * 1000).toISOString(),
    };
    let envelope: Envelope;
    try {
      const { assertion, secret } = await touch(
        await challengeText(request),
        me.rp_id,
        key.credential,
      );
      const signed = await unlock(shown.key, key, secret)
        .then((opened) => exchange.signOrder(shown.request, opened, request.signed_at))
        .finally(() => wipe(secret));
      const sealed = await seal(page.engine, signed, content);
      envelope = { request, assertion, sealed, locked: null };
    } catch (e) {
      const again = tapped ? "可以再试一次" : "可以再滑一次";
      const [title, description] = whyUnsigned(e, "订单没有发送", again);
      toast.error(title, { description });
      move("SIGN_FAILED");
      // Whether something stands in its way by now is read again.
      await load();
      return;
    }
    move("SIGNED");
    try {
      const r = await send(envelope);
      if (r.state === "applied") {
        move("TAKEN");
        return void client.invalidateQueries();
      }
      if (r.state === "failed") toast.error(r.answer);
      else setWhy("引擎没有回复。先别重签，关掉这里看一下结果");
      move(r.state === "failed" ? "RETURNED" : "NO_ANSWER");
    } catch (e) {
      // Turned away it was not sent. Without an answer nobody knows, and that must stay to be read.
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) toast.error(e.message);
      else setWhy("不知道订单有没有送到。先别重签，关掉这里看一下结果");
      move("RETURNED");
    }
    await load();
  };

  const body =
    o && summary ? Object.entries(JSON.parse(o.shown.request.body) as Record<string, unknown>) : [];
  const unread = o !== undefined && summary === null;
  const may = state === "ready" && !unread;
  const doing = {
    signing: "等你验证",
    submitting: "引擎正在核对",
    done: "已提交",
    loading: "正在读取",
  }[state];
  const said = unread ? "这份请求里有看不懂的内容，不能签名" : why;
  return (
    <Sheet
      open
      onClose={onClose}
      close
      title={summary ? "确认订单" : o ? "看不懂的订单" : "正在读取"}
      beside={
        <span className="min-w-11 text-right text-[0.8125rem] text-muted-foreground tabular-nums">
          {o &&
            state !== "closed" &&
            left(new Date(Date.parse(o.shown.expires_at) - ahead).toISOString())}
        </span>
      }
      foot={
        <>
          {said && <Why>{said}</Why>}
          {blocked && state !== "closed" && (
            <p role="status" className="px-4 pb-1 text-center text-sm text-warning">
              {blocked}
            </p>
          )}
          {state === "closed" ? (
            <Do second onClick={onClose}>
              关闭
            </Do>
          ) : tapped ? (
            <Do signs tall disabled={!may} onClick={() => void sign()}>
              {doing ?? "签名并发送"}
            </Do>
          ) : (
            <div
              // Slid over, it is never the start of pulling down the sheet.
              data-base-ui-swipe-ignore=""
              onPointerDownCapture={(e) => {
                pressed.current = { x: e.clientX, until: lifted() };
              }}
              onClick={(e) => {
                const moved = Math.abs(e.clientX - (pressed.current?.x ?? -99));
                if (may && moved < 4) setTapped(true);
              }}
            >
              <GlassSlideToConfirm
                key={state === "loading" ? "loading" : "slide"}
                size="lg"
                disabled={!may}
                pendingLabel={doing ?? ""}
                successLabel="已提交"
                fillClassName="bg-primary text-primary-foreground"
                className="w-full"
                onConfirm={async () => {
                  await pressed.current?.until;
                  await sign();
                  // The thumb goes back, to be slid again.
                  if (now.current !== "done") throw new Error("not handed over");
                }}
              >
                {state === "loading" ? "正在读取" : "滑动签名并发送"}
              </GlassSlideToConfirm>
            </div>
          )}
        </>
      }
    >
      {o && (
        <>
          {summary && (
            <div className="pb-5 text-center">
              <p className="text-[1.75rem] leading-tight font-semibold text-title">
                {headOf(summary).does}
              </p>
              {headOf(summary).what.map((w) => (
                <p key={w} className="pt-1.5 text-muted-foreground">
                  {w}
                </p>
              ))}
            </div>
          )}
          <dl className={`${PANEL} py-1`}>
            {summary && (
              <>
                <Line name="价格">{priceOf(summary)}</Line>
                <Line name="方式">
                  {summary.terms.map((t) => (
                    <span key={t} className="block">
                      {t}
                    </span>
                  ))}
                </Line>
              </>
            )}
            <Line name="账户">
              {exchangeName(o.shown.capability)}，{o.shown.account}
            </Line>
          </dl>
          <Head>{ESTIMATED}</Head>
          <dl className={`${PANEL} py-1`}>
            {[...o.shown.estimate, ["持仓", o.shown.position] as const].map(([k, v]) => (
              <Line key={k} name={k}>
                {v}
              </Line>
            ))}
          </dl>
          <Head>{UNCHECKED}</Head>
          <p className="px-4 leading-6 wrap-anywhere">{o.why}</p>
          <GlassAccordion
            className="mt-5"
            variant="tiles"
            value={whole || unread ? ["request"] : []}
            onValueChange={(v: string[]) => setWhole(v.length > 0)}
          >
            <GlassAccordionItem value="request">
              <GlassAccordionTrigger>真正签名的内容</GlassAccordionTrigger>
              <GlassAccordionContent>
                <div ref={request} className="font-mono text-xs leading-[1.375rem]">
                  <div className="break-all">
                    <span className="text-muted-foreground">{o.shown.request.method}</span>{" "}
                    {o.shown.request.url}
                  </div>
                  {unread && <div className="break-all">{o.shown.request.body}</div>}
                  {body.map(([k, v]) => (
                    <div key={k} className="flex gap-4">
                      <span className="w-16 shrink-0 text-muted-foreground">{k}</span>
                      <span className="break-all">
                        {typeof v === "string" ? v : JSON.stringify(v)}
                      </span>
                    </div>
                  ))}
                </div>
              </GlassAccordionContent>
            </GlassAccordionItem>
          </GlassAccordion>
        </>
      )}
    </Sheet>
  );
}
