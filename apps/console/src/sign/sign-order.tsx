import { hashOf, hex } from "@sunshine/shared/bytes";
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
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, clockAhead, lockedKey, readOrder, send, useMe } from "@/api";
import { Do, Sheet, Why } from "@/parts/sheet";
import { left, UNCHECKED } from "@/words";
import { ALGORITHMS } from "@sunshine/shared/algorithms";
import { seal } from "@sunshine/shared/seal";
import { open as unlock, touch } from "./vault";

const TOO_LATE = "这张单快过期了，不能再签名";

/** What stands in the way of a signature now, in the order a person should hear it. */
function whyNot(p: OrderPage, submitting: boolean): string {
  const away = p.link === "offline";
  if (submitting) return away ? "引擎离线，结果还不清楚。它恢复后会自己查询，不要再签" : "";
  if (p.signed) return "已签名，引擎还没有回复。结果出来前不要再签";
  if (away) return "引擎离线，恢复后才能签名";
  if (p.engine?.stop === "stopped") return "紧急停止中，解除后才能签名";
  return "";
}

/** Signs one order. The trade key is opened here, for as long as the signing takes. */
export function SignOrder({ id, onClose }: { id: string; onClose: () => void }) {
  const me = useMe();
  const client = useQueryClient();
  const [state, setState] = useState(() => initial("signing_page"));
  const [page, setPage] = useState<{ order: OrderRecord; engine: string } | null>(null);
  const [key, setKey] = useState<Locked | null>(null);
  const [why, setWhy] = useState("");
  /** Why it cannot be signed just now, though it may be again soon. */
  const [blocked, setBlocked] = useState("");
  const [ahead, setAhead] = useState(0);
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
      setBlocked(whyNot(r, now.current === "submitting"));
      if (now.current === "submitting") return;
      // The order being read stays as it is: only whether it can still be signed is news.
      setPage((p) => ({
        order: now.current === "ready" && p ? p.order : order,
        engine: r.seal_key,
      }));
      const open = ["waiting", "resign"].includes(order.state);
      if (open) setKey(await lockedKey(order.shown.key));
      const time =
        Date.parse(order.shown.expires_at) - Date.now() - off > order.shown.window * 1000;
      if (!open) setWhy(`这张单${label("order", order.state)}，不能再签名`);
      else if (!time) setWhy(TOO_LATE);
      move(open && time ? "SIGNABLE" : "NOT_SIGNABLE");
    } catch (e) {
      setBlocked(e instanceof ApiError ? e.message : "读不出来，正在重试");
      move("LOAD_FAILED");
    }
  }, [id, move]);
  useEffect(() => {
    // It sets state only once the server has answered.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
    const reads = ["loading", "ready", "submitting"];
    const t = setInterval(() => reads.includes(now.current) && void load(), 3000);
    return () => clearInterval(t);
  }, [load]);
  const o = page?.order;
  useEffect(() => {
    const t = setInterval(() => {
      tick((n) => n + 1);
      const s = o?.shown;
      if (s && Date.parse(s.expires_at) - Date.now() - ahead <= s.window * 1000)
        if (move("NOT_SIGNABLE")) setWhy(TOO_LATE);
    }, 1000);
    return () => clearInterval(t);
  }, [o, ahead, move]);

  const sign = async () => {
    if (!page || !key || !me || !move("CONFIRM")) return;
    setWhy("");
    const { shown } = page.order;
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
      const opened = await unlock(shown.key, key, secret);
      const headers = await ALGORITHMS[shown.algorithm]!.sign(
        opened,
        request.signed_at,
        shown.request,
      );
      const sealed = await seal(page.engine, headers, content);
      envelope = { request, assertion, sealed, locked: null };
    } catch {
      setWhy("没有通过验证，什么都没发送");
      move("SIGN_FAILED");
      return;
    }
    move("SIGNED");
    try {
      const r = await send(envelope);
      if (r.state === "applied") {
        move("TAKEN");
        await client.invalidateQueries();
        return onClose();
      }
      setWhy(r.state === "failed" ? r.answer : "引擎没有回复。先别重签，关掉这里看一下结果");
      move(r.state === "failed" ? "RETURNED" : "NO_ANSWER");
    } catch (e) {
      setWhy(e instanceof ApiError ? e.message : "提交时出错了");
      move("RETURNED");
    }
    await load();
  };

  const body = o ? Object.entries(JSON.parse(o.shown.request.body) as Record<string, unknown>) : [];
  const unknown = o && !ALGORITHMS[o.shown.algorithm];
  const said = unknown ? "这个版本的页面还不会签这种单，请刷新" : why;
  return (
    <Sheet
      open
      onClose={onClose}
      title={o?.shown.title ?? "正在读取"}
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
          ) : (
            <Do
              signs
              disabled={state !== "ready" || blocked !== "" || unknown}
              onClick={() => void sign()}
            >
              {{
                signing: "等你验证",
                submitting: "引擎正在核对",
                done: "已提交",
                loading: "正在读取",
              }[state] ?? "签名并发送"}
            </Do>
          )}
        </>
      }
    >
      {o && (
        <>
          <dl className="grid grid-cols-[4.5rem_1fr] gap-x-4 gap-y-2 leading-6 tabular-nums [&_dt]:text-muted-foreground">
            <dt>价格</dt>
            <dd>{o.shown.price}</dd>
            <dt>持仓</dt>
            <dd>{o.shown.position}</dd>
            <dt>账户</dt>
            <dd>
              {o.shown.venue}，{o.shown.account}
              {o.shown.demo && <span className="text-warning">，模拟盘</span>}
            </dd>
            {state !== "closed" && (
              <>
                <dt>剩余时间</dt>
                <dd className="text-warning">
                  {left(new Date(Date.parse(o.shown.expires_at) - ahead).toISOString())}
                </dd>
              </>
            )}
          </dl>
          <h3 className="pt-5 pb-1 text-[0.8125rem] text-dim">{UNCHECKED}</h3>
          <p className="leading-6">{o.why}</p>
          <h3 className="pt-5 pb-2 text-[0.8125rem] text-dim">真正签名的内容</h3>
          <div className="-mx-2 rounded-[1.375rem] bg-title/6 px-4 py-3 font-mono text-xs leading-[1.375rem]">
            <div className="break-all">
              <span className="text-muted-foreground">{o.shown.request.method}</span>{" "}
              {o.shown.request.path}
            </div>
            {body.map(([k, v]) => (
              <div key={k} className="flex gap-4">
                <span className="w-16 shrink-0 text-muted-foreground">{k}</span>
                <span className="break-all">{typeof v === "string" ? v : JSON.stringify(v)}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </Sheet>
  );
}
