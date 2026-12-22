import { Button, buttonVariants } from "@sunshine/kit/button";
import { cn } from "@sunshine/kit/utils";
import { hashOf, hex } from "@sunshine/shared/bytes";
import { initial, step } from "@sunshine/shared/machine";
import type { OrderRecord } from "@sunshine/shared/records";
import { challengeText, REQUEST_SECONDS, type OwnerRequest } from "@sunshine/shared/requests";
import { Fingerprint } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ALGORITHMS } from "./algorithms.ts";
import { answer, ApiError, CONSOLE, me, order as read, RP_ID, submit } from "./api.ts";
import { KeyForm } from "./key-form.tsx";
import { seal } from "./seal.ts";
import { forget, kept, open, touch, type Kept } from "./vault.ts";

const id = decodeURIComponent(location.hash.slice(1));
const back = `${CONSOLE}/orders/${encodeURIComponent(id)}`;
const login = `${CONSOLE}/login?then=${encodeURIComponent(`/orders/${id}`)}`;

function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="grid min-h-8 grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-2 py-1 text-sm">
      <span className="text-muted-foreground">{name}</span>
      <span className="break-words tabular-nums">{children}</span>
    </div>
  );
}
const left = (until: string, ahead: number) => {
  const s = Math.max(0, Math.floor((Date.parse(until) - Date.now() - ahead) / 1000));
  return s >= 3600
    ? `${Math.floor(s / 3600)} 小时`
    : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function Sign() {
  const [state, setState] = useState(() => initial("signing_page"));
  const [o, setOrder] = useState<OrderRecord | null>(null);
  const [engine, setEngine] = useState("");
  const [key, setKey] = useState<Kept | null>(null);
  const [asking, setAsking] = useState(false);
  const [why, setWhy] = useState("");
  const [out, setOut] = useState(false);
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
      const who = await me();
      setAhead(who.ahead);
      if (who.role !== "owner") {
        setOut(true);
        return;
      }
      const r = await read(id);
      setOrder(r.order);
      setEngine(r.seal_key);
      setKey((await kept(r.order.shown.algorithm)) ?? null);
      const open_ = ["waiting", "resign"].includes(r.order.state);
      const time =
        Date.parse(r.order.shown.expires_at) - Date.now() - who.ahead > r.order.shown.window * 1000;
      if (!open_) setWhy("这张单已经不能签名了");
      else if (!time) setWhy(`剩余时间不够 ${r.order.shown.window} 秒，不能签名了`);
      move(open_ && time ? "SIGNABLE" : "NOT_SIGNABLE");
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setWhy("没有这张订单");
        move("NOT_SIGNABLE");
        return;
      }
      setWhy(e instanceof ApiError ? e.message : "读不出来，正在重试");
      move("LOAD_FAILED");
    }
  }, [move]);
  useEffect(() => {
    // It sets state only once the server has answered.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
    // Read again while the page has nothing to show; once it has, this changes nothing.
    const t = setInterval(() => now.current === initial("signing_page") && void load(), 3000);
    return () => clearInterval(t);
  }, [load]);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const sign = async () => {
    if (!o || !key || !move("CONFIRM")) return;
    setWhy("");
    const { shown } = o;
    const content = await hashOf(shown);
    // The exchange's 30 seconds start here; the engine's clock and this one were just compared.
    const at = new Date(Date.now() + ahead);
    const request: OwnerRequest = {
      id: crypto.randomUUID(),
      kind: "sign_order",
      target: o.id,
      hash: hex(content),
      signed_at: at.toISOString(),
      expires_at: new Date(at.getTime() + REQUEST_SECONDS * 1000).toISOString(),
    };
    let envelope: Parameters<typeof submit>[0];
    try {
      const { assertion, secret } = await touch(await challengeText(request), RP_ID);
      const headers = await ALGORITHMS[shown.algorithm]!.sign(
        await open(shown.algorithm, key, secret),
        request.signed_at,
        shown.request,
      );
      envelope = { request, assertion, sealed: await seal(key.engine, headers, content) };
    } catch {
      setWhy("没有通过验证，什么都没发送");
      move("SIGN_FAILED");
      return;
    }
    move("SIGNED");
    try {
      let r = await submit(envelope);
      while (r.state === "waiting") {
        await new Promise((done) => setTimeout(done, 500));
        r = await answer(request.id).catch(() => r);
      }
      if (r.state === "applied") {
        move("TAKEN");
        location.replace(back);
        return;
      }
      setWhy(r.state === "failed" ? r.answer : "引擎没有回复。先别重签，回到订单看一下结果");
      move(r.state === "failed" ? "RETURNED" : "NO_ANSWER");
    } catch (e) {
      setWhy(e instanceof ApiError ? e.message : "提交时出错了");
      move("RETURNED");
    }
    await load();
  };

  const page = (children: ReactNode) => (
    <main className="mx-auto flex min-h-svh w-full max-w-lg flex-col gap-6 bg-background px-4 py-6">
      {children}
    </main>
  );
  if (out)
    return page(
      <>
        <h1 className="text-xl font-semibold">先登录</h1>
        <p className="text-sm text-muted-foreground">用主人的通行密钥登录后，再回来签名。</p>
        <a href={login} className={buttonVariants({ size: "lg" })}>
          去登录
        </a>
      </>,
    );
  if (!o)
    return page(
      <p role="status" className="text-sm text-muted-foreground">
        {why || "正在读取"}
      </p>,
    );
  const { shown } = o;
  const algorithm = ALGORITHMS[shown.algorithm];
  if (!algorithm)
    return page(<p role="alert">这个页面不支持 {shown.venue} 的签名方式，要先更新签名页。</p>);
  if (asking || (!key && state === "ready"))
    return page(
      <>
        <KeyForm
          algorithm={shown.algorithm}
          a={algorithm}
          engine={engine}
          done={() => {
            setAsking(false);
            void kept(shown.algorithm).then((k) => setKey(k ?? null));
          }}
        />
        <a href={back} className="text-center text-sm text-muted-foreground">
          返回订单
        </a>
      </>,
    );
  const moved = key !== null && key.engine !== engine;
  const body = Object.entries(JSON.parse(shown.request.body) as Record<string, unknown>);
  return page(
    <>
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">
          #{o.id} {shown.venue}
          {shown.demo && <span className="text-warning">，模拟盘</span>}
        </p>
        <h1 className="text-xl font-semibold text-balance">{shown.title}</h1>
        <p className="text-sm leading-6 text-muted-foreground">{o.why}</p>
      </div>
      <div className="flex flex-col">
        <Row name="价格">{shown.price}</Row>
        <Row name="最大亏损">
          {o.kind === "close" ? "平仓，不增加" : `$${shown.loss}，不含手续费`}
        </Row>
        <Row name="持仓变化">{shown.position}</Row>
        <Row name="剩余时间">
          <span className="text-warning">{left(shown.expires_at, ahead)}</span>
        </Row>
      </div>
      <section className="flex flex-col gap-2">
        <h2 className="text-xs font-medium text-muted-foreground">
          真正签名的内容，会原样发给交易所
        </h2>
        <div className="rounded-lg border bg-card px-3 py-2 font-mono text-xs leading-6">
          <div className="break-all">
            {shown.request.method} {shown.request.path}
          </div>
          {body.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4">
              <span className="text-muted-foreground">{k}</span>
              <span className="text-right break-all">
                {typeof v === "string" ? v : JSON.stringify(v)}
              </span>
            </div>
          ))}
        </div>
      </section>
      <div className="mt-auto flex flex-col gap-3">
        {why && (
          <p role="alert" className="text-sm text-warning">
            {why}
          </p>
        )}
        {moved && (
          <p role="alert" className="text-sm text-destructive">
            引擎的指纹变了，和存密钥时不一样。如果你没有重装过引擎，不要签名。确认没问题的话，删除密钥再重新存一次。
          </p>
        )}
        <div className="flex gap-2">
          <a
            href={back}
            className={cn(buttonVariants({ variant: "outline", size: "lg" }), "flex-1")}
          >
            返回
          </a>
          {state !== "closed" && (
            <Button
              size="lg"
              className="flex-[2]"
              disabled={state !== "ready" || moved}
              onClick={() => void sign()}
            >
              <Fingerprint data-icon="inline-start" />
              {{
                signing: "等你验证",
                submitting: "引擎正在核对",
                done: "已提交",
                loading: "正在读取",
              }[state] ?? "签名并发送"}
            </Button>
          )}
        </div>
        {key && (
          <button
            type="button"
            className="self-center text-xs text-muted-foreground underline-offset-4 hover:underline"
            onClick={() => void forget(shown.algorithm).then(() => setKey(null))}
          >
            删除这台手机上的交易密钥
          </button>
        )}
      </div>
    </>,
  );
}
