import { Button, buttonVariants } from "@sunshine/kit/button";
import { cn } from "@sunshine/kit/utils";
import { hashOf, hex } from "@sunshine/shared/bytes";
import { initial, label, step } from "@sunshine/shared/machine";
import type { OrderRecord } from "@sunshine/shared/records";
import type { OrderPage } from "@sunshine/shared/views";
import {
  challengeText,
  REQUEST_SECONDS,
  type Locked,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { Fingerprint } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ALGORITHMS } from "./algorithms.ts";
import { ApiError, CONSOLE, lockedKey, me, order as read, RP_ID, settle } from "./api.ts";
import { NotYou, Screen } from "./screen.tsx";
import { seal } from "./seal.ts";
import { open, touch } from "./vault.ts";

const id = decodeURIComponent(location.hash.slice(1));
const back = `${CONSOLE}/orders/${encodeURIComponent(id)}`;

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

const TOO_LATE = "这张单快过期了，不能再签名";

/** What stands in the way of a signature now, in the order a person should hear it. */
function whyNot(p: OrderPage, submitting: boolean): string {
  const away = p.link === "offline";
  if (submitting) return away ? "引擎离线，结果还不清楚。它恢复后会自己查询，不要再签" : "";
  if (p.signed) return "已签名，引擎还没有回复。结果出来前不要再签";
  if (away) return "引擎离线，恢复后才能签名";
  if (!p.engine) return "";
  if (p.engine.stop === "stopped") return "紧急停止中，解除后才能签名";
  const { held, total_limit } = p.engine;
  if (p.order.kind === "open" && Number(held) + Number(p.order.shown.loss) > Number(total_limit))
    return `超过总限额：已占用 $${held}，上限 $${total_limit}`;
  return "";
}

export function Sign() {
  const [state, setState] = useState(() => initial("signing_page"));
  const [o, setOrder] = useState<OrderRecord | null>(null);
  const [engine, setEngine] = useState("");
  const [key, setKey] = useState<Locked | null>(null);
  const [why, setWhy] = useState("");
  const [out, setOut] = useState("");
  /** Why it cannot be signed just now, though it may be again soon. */
  const [blocked, setBlocked] = useState("");
  const [trouble, setTrouble] = useState("");
  const [limit, setLimit] = useState("");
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
    if (!id) {
      setWhy("没有要签的单");
      return void move("NOT_SIGNABLE");
    }
    try {
      const who = await me();
      setAhead(who.ahead);
      if (who.role !== "owner") {
        setOut(who.role);
        return;
      }
      const r = await read(id);
      setTrouble("");
      if (r.engine) setLimit(`已占用 $${r.engine.held}，上限 $${r.engine.total_limit}`);
      setBlocked(whyNot(r, now.current === "submitting"));
      if (now.current === "submitting") return;
      // The order being read stays as it is: only whether it can still be signed is news.
      if (now.current !== "ready") setOrder(r.order);
      setEngine(r.seal_key);
      const open_ = ["waiting", "resign"].includes(r.order.state);
      if (open_) setKey(await lockedKey(r.order.shown.key));
      const time =
        Date.parse(r.order.shown.expires_at) - Date.now() - who.ahead > r.order.shown.window * 1000;
      if (!open_) setWhy(`这张单${label("order", r.order.state)}，不能再签名`);
      else if (!time) setWhy(TOO_LATE);
      move(open_ && time ? "SIGNABLE" : "NOT_SIGNABLE");
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setWhy(e.message);
        move("NOT_SIGNABLE");
        return;
      }
      setTrouble(e instanceof ApiError ? e.message : "读不出来，正在重试");
      move("LOAD_FAILED");
    }
  }, [move]);
  useEffect(() => {
    // It sets state only once the server has answered.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
    const reads = ["loading", "ready", "submitting"];
    const t = setInterval(() => reads.includes(now.current) && void load(), 3000);
    return () => clearInterval(t);
  }, [load]);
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
    let envelope: Parameters<typeof settle>[0];
    try {
      const { assertion, secret } = await touch(
        await challengeText(request),
        RP_ID,
        key.credential,
      );
      const opened = await open(shown.key, key, secret);
      if (opened.engine !== engine) {
        setWhy("引擎的指纹变了，没有签名。确认是你重装了引擎，再重新添加这把密钥");
        move("SIGN_FAILED");
        return;
      }
      const headers = await ALGORITHMS[shown.algorithm]!.sign(
        opened.key,
        request.signed_at,
        shown.request,
      );
      envelope = {
        request,
        assertion,
        sealed: await seal(opened.engine, headers, content),
        locked: null,
      };
    } catch {
      setWhy("没有通过验证，什么都没发送");
      move("SIGN_FAILED");
      return;
    }
    move("SIGNED");
    try {
      const r = await settle(envelope);
      if (r.state === "applied") {
        move("TAKEN");
        location.replace(back);
        return;
      }
      setWhy(r.state === "failed" ? r.answer : "引擎没有回复。先别重签，回到订单看一下结果");
      move(r.state === "failed" ? "RETURNED" : "NO_ANSWER");
    } catch (e) {
      setTrouble(e instanceof ApiError ? e.message : "提交时出错了");
      move("RETURNED");
    }
    await load();
  };

  if (out) return <NotYou role={out} then={`/orders/${id}`} />;
  if (!o)
    return (
      <Screen>
        <p role="status" className="text-sm text-muted-foreground">
          {why || trouble || "正在读取"}
        </p>
        <a
          href={`${CONSOLE}/orders`}
          className={buttonVariants({ variant: "outline", size: "lg" })}
        >
          返回
        </a>
      </Screen>
    );
  const { shown } = o;
  const algorithm = ALGORITHMS[shown.algorithm];
  if (!algorithm)
    return (
      <Screen>
        <p role="alert">要先更新签名页</p>
      </Screen>
    );
  const body = Object.entries(JSON.parse(shown.request.body) as Record<string, unknown>);
  return (
    <Screen>
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">
          #{o.id} {shown.venue}
          {shown.demo && <span className="text-warning">，模拟盘</span>}
        </p>
        <h1 className="text-xl font-semibold text-balance">{shown.title}</h1>
        <p className="text-sm leading-6 text-muted-foreground">{o.why}</p>
      </div>
      <div className="flex flex-col">
        <Row name="策略">{shown.strategy}</Row>
        <Row name="账户">{shown.account}</Row>
        <Row name="价格">{shown.price}</Row>
        <Row name="最大亏损">
          {o.kind === "close" ? "平仓，不增加" : `$${shown.loss}，不含手续费`}
        </Row>
        {o.kind === "open" && limit && <Row name="总限额">{limit}</Row>}
        <Row name="持仓变化">{shown.position}</Row>
        {state !== "closed" && (
          <Row name="剩余时间">
            <span className="text-warning">{left(shown.expires_at, ahead)}</span>
          </Row>
        )}
      </div>
      <section className="flex flex-col gap-2">
        <h2 className="text-xs font-medium text-muted-foreground">签名的内容</h2>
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
        {(trouble || blocked) && state !== "closed" && (
          <p role="status" className="text-sm text-warning">
            {trouble || blocked}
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
              disabled={state !== "ready" || blocked !== ""}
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
      </div>
    </Screen>
  );
}
