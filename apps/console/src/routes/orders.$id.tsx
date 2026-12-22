import { Mark } from "@sunshine/kit/mark";
import { label } from "@sunshine/shared/machine";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Activity, X } from "lucide-react";
import { z } from "zod";
import { queries, useMe } from "@/api";
import { useAsk } from "@/parts/confirm";
import {
  Act,
  Chip,
  Chips,
  Facts,
  Failed,
  Item,
  Loading,
  SIGNABLE,
  Step,
  Steps,
  Thing,
  Tick,
  Words,
} from "@/parts/frame";
import { Sheets } from "@/parts/sheet";
import { SignOrder } from "@/sign/sign-order";
import { isStopped, left, orderNow, story } from "@/words";

export const Route = createFileRoute("/orders/$id")({
  // A message leads here with the question already asked.
  validateSearch: z.object({ sign: z.literal(true).optional().catch(undefined) }),
  component: Order,
});

function Order() {
  const { id } = Route.useParams();
  const { sign } = Route.useSearch();
  const move = Route.useNavigate();
  const sheet = (sign: true | undefined) => void move({ search: { sign }, replace: true });
  const { data, error } = useQuery({ ...queries.order(id), refetchInterval: 1500 });
  const board = useQuery(queries.board).data;
  const me = useMe();
  const ask = useAsk();
  const go = useNavigate();
  if (error && !data) return <Failed error={error} />;
  if (!data || !me) return <Loading title={`#${id}`} back="/orders" />;
  const { order: o, steps, signed } = data;
  const { shown } = o;
  const venue = board?.venues.find((v) => v.name === shown.venue);
  const owner = me.role === "owner";
  const signable = SIGNABLE.includes(o.state);
  const open = signable && !signed;
  // Stopped or without the engine nothing can be signed: that is said in this place instead.
  const held = isStopped(board) || board?.link.state === "offline";
  const reject = () =>
    ask({
      title: `拒绝 #${o.id}？`,
      button: "拒绝",
      danger: true,
      wish: { kind: "reject_order", target: o.id },
      done: "已拒绝",
    });
  const now = signed
    ? "已签名，引擎还没有回复。结果出来前不要再签"
    : open
      ? owner
        ? ""
        : "等管理员签名"
      : ["recorded", "sent", "checking"].includes(o.state)
        ? orderNow(o.state, owner)
        : "";
  return (
    <>
      <Thing
        of="order"
        no={`#${o.id}`}
        title={shown.title}
        back="/orders"
        more={
          <>
            <Item icon={Activity} onSelect={() => void go({ to: `/strategies/${o.strategy}` })}>
              看策略
            </Item>
            {open && owner && (
              <Item icon={X} danger onSelect={reject}>
                拒绝这张单
              </Item>
            )}
          </>
        }
      >
        <Chips>
          <Chip live>
            <Mark state={signed ? "sent" : o.state} />
            {signed ? "已签名，等引擎回复" : label("order", o.state)}
          </Chip>
          {signable && (
            <Chip>
              剩 <Tick f={() => left(shown.expires_at)} />
            </Chip>
          )}
          <Chip to={`/strategies/${o.strategy}`}>
            <span className="truncate">{shown.strategy}</span>
          </Chip>
          <Chip dim>v{o.version.split("@")[1]}</Chip>
          <Chip dim to={venue && `/versions/${encodeURIComponent(venue.id)}`}>
            {shown.venue}，{shown.account}
          </Chip>
          {shown.demo && <Chip warn>模拟盘</Chip>}
        </Chips>
        {now && (
          <p role="status" className="px-5 pt-5 text-[0.9375rem] text-info">
            {now}
            {o.state === "checking" && o.window_ends && (
              <Tick
                f={() => {
                  const s = Math.ceil((Date.parse(o.window_ends!) + 5000 - Date.now()) / 1000);
                  return s > 0 ? `，最多 ${s} 秒后有结论` : "，正在确认";
                }}
              />
            )}
          </p>
        )}
        <Words>{o.why}</Words>
        <Facts
          list={[
            shown.legs.length > 1 && [
              `${shown.legs.length} 条腿`,
              shown.legs.map((l) => (
                <span key={l.side + l.name} className="block">
                  {l.side === "buy" ? "买入" : "卖出"} {l.name} × {l.size}，{l.price}
                </span>
              )),
            ],
            ["价格", shown.price],
            ["最大亏损", o.kind === "close" ? "平仓，不增加" : `${shown.loss}，不含手续费`],
            ["持仓", shown.position],
            o.fill !== "" && ["成交", o.fill],
            o.note !== "" && [
              signable ? "上次没签成" : "说明",
              <span key="note" className={signable ? "text-warning" : ""}>
                {o.note}
              </span>,
            ],
          ]}
        />
        <Steps>
          <Step who={shown.strategy} what="提出这张单" at={o.created_at} />
          {steps.map((t) => {
            const [who, what] = story(t, owner);
            return <Step key={t.seq} who={who} what={what} at={t.at} />;
          })}
        </Steps>
      </Thing>
      {open && owner && !held && (
        <Act onClick={() => sheet(true)}>{o.state === "resign" ? "再签一次" : "签名下单"}</Act>
      )}
      <Sheets>{sign && owner && <SignOrder id={o.id} onClose={() => sheet(undefined)} />}</Sheets>
    </>
  );
}
