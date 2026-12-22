import { Button, buttonVariants } from "@sunshine/kit/button";
import { savedLook } from "@sunshine/kit/look";
import { Mark } from "@sunshine/kit/mark";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import type { OrderRecord } from "@sunshine/shared/records";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Bot, Fingerprint } from "lucide-react";
import { queries, useMe } from "@/api";
import { useAsk } from "@/parts/confirm";
import { Failed, Loading, Meta, Page, Prop, Section, SIGNABLE, Step, Tick } from "@/parts/page";
import { left, orderNow, story } from "@/words";

export const Route = createFileRoute("/orders/$id")({ component: Order });

function Facts({ o, name, signed }: { o: OrderRecord; name: string; signed: boolean }) {
  return (
    <>
      <Prop label="状态">
        <Mark state={signed ? "sent" : o.state} />
        {signed ? "已签名，等引擎回复" : label("order", o.state)}
      </Prop>
      <Prop label="策略">
        <span className="truncate">{name}</span>
        <Meta>v{o.version.split("@")[1]}</Meta>
      </Prop>
      <Prop label="交易所">
        {o.shown.venue}
        <Meta>账户 {o.shown.account}</Meta>
        {o.shown.demo && <Meta className="text-warning">模拟盘</Meta>}
      </Prop>
      <Prop label="价格">{o.shown.price}</Prop>
      <Prop label="最大亏损">
        <span className="tabular-nums">
          {o.kind === "close" ? "平仓，不增加" : `$${o.shown.loss}，不含手续费`}
        </span>
      </Prop>
      <Prop label="持仓变化">
        <span className="tabular-nums">{o.shown.position}</span>
      </Prop>
      {SIGNABLE.includes(o.state) && (
        <Prop label="剩余时间">
          <span className="text-warning tabular-nums">
            <Tick f={() => left(o.shown.expires_at)} />
          </span>
        </Prop>
      )}
      {o.fill && <Prop label="成交">{o.fill}</Prop>}
      {o.note && <Prop label={SIGNABLE.includes(o.state) ? "上次没签成" : "说明"}>{o.note}</Prop>}
    </>
  );
}

function Order() {
  const { id } = Route.useParams();
  const { data, error } = useQuery({ ...queries.order(id), refetchInterval: 1500 });
  const board = useQuery(queries.board).data;
  const me = useMe();
  const ask = useAsk();
  if (error && !data) return <Failed error={error} />;
  if (!data || !me)
    return <Loading crumbs={[{ text: "审批", to: "/orders" }, { text: `#${id}` }]} />;
  const { order: o, steps } = data;
  const name = board?.strategies.find((s) => s.id === o.strategy)?.name ?? o.strategy;
  const open = SIGNABLE.includes(o.state) && !data.signed;
  const reject = () =>
    ask({
      title: `拒绝 #${o.id}？`,
      text: "这张单不会成交，策略会知道你拒绝了。",
      button: "拒绝",
      danger: true,
      wish: { kind: "reject_order", target: o.id },
      done: "已拒绝",
    });
  return (
    <Page crumbs={[{ text: "审批", to: "/orders" }, { text: `#${o.id} ${o.shown.title}` }]}>
      <div className="lg:grid lg:min-h-full lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-8 px-4 py-6 md:px-8 md:py-10">
          <div className="flex flex-col gap-3">
            <h2 className="text-xl font-semibold text-balance md:text-2xl">{o.shown.title}</h2>
            <p className="text-sm leading-6 text-muted-foreground">{o.why}</p>
          </div>
          <Section
            title={o.shown.legs.length > 1 ? `${o.shown.legs.length} 条腿，一起成交` : "订单"}
          >
            <div className="rounded-lg border bg-card">
              {o.shown.legs.map((l) => (
                <div
                  key={l.side + l.name}
                  className="flex min-h-11 items-center gap-3 border-b px-3 py-2 text-sm last:border-b-0 md:px-4"
                >
                  <span className={l.side === "buy" ? "text-gain" : "text-loss"}>
                    {l.side === "buy" ? "买入" : "卖出"}
                  </span>
                  <span className="min-w-0 flex-1">{l.name}</span>
                  <span className="text-muted-foreground tabular-nums">× {l.size}</span>
                  <span className="tabular-nums">{l.price}</span>
                </div>
              ))}
            </div>
          </Section>
          <div className="flex flex-col lg:hidden">
            <Facts o={o} name={name} signed={data.signed} />
          </div>
          <Section title="经过">
            <ol className="flex flex-col">
              <Step
                who={name}
                what="提出这张单"
                at={o.created_at}
                icon={
                  <span className="flex size-4 items-center justify-center rounded-full bg-secondary">
                    <Bot className="size-3" />
                  </span>
                }
              />
              {steps.map((t) => {
                const [who, what] = story(t, me.role === "owner");
                return <Step key={t.seq} who={who} what={what} state={t.to} at={t.at} />;
              })}
            </ol>
          </Section>
          <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-10 border-t bg-background px-4 py-3 md:sticky md:bottom-0 md:px-0">
            {open && me.role === "owner" ? (
              <div className="flex gap-2">
                <Button variant="outline" size="lg" className="flex-1" onClick={reject}>
                  拒绝
                </Button>
                <a
                  href={`${me.sign_origin}/?look=${savedLook()}#${o.id}`}
                  className={cn(buttonVariants({ size: "lg" }), "flex-[2]")}
                >
                  <Fingerprint data-icon="inline-start" />
                  {o.state === "resign" ? "再签一次" : "签名下单"}
                </a>
              </div>
            ) : (
              <p role="status" className="flex min-h-10 items-center gap-2 text-sm">
                <Mark state={data.signed ? "sent" : o.state} />
                <span>
                  {data.signed
                    ? "已签名，引擎还没有回复。结果出来前不要再签"
                    : open
                      ? "等管理员签名"
                      : orderNow(o.state, me.role === "owner")}
                  {o.state === "checking" && o.window_ends && (
                    <Tick
                      f={() => {
                        const s = Math.ceil(
                          (Date.parse(o.window_ends!) + 5000 - Date.now()) / 1000,
                        );
                        return s > 0 ? `，最多 ${s} 秒后有结论` : "，正在确认";
                      }}
                    />
                  )}
                </span>
              </p>
            )}
          </div>
        </div>
        <aside className="hidden border-l px-5 py-8 lg:block">
          <Facts o={o} name={name} signed={data.signed} />
        </aside>
      </div>
    </Page>
  );
}
