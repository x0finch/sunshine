import { Mark } from "@sunshine/kit/mark";
import { exchangeName, summaryOf, titleOfOrder } from "@sunshine/capabilities/sign";
import { label } from "@sunshine/shared/machine";
import { numbered } from "@sunshine/shared/versions";
import { priceOf } from "@sunshine/capabilities/sign";
import type { OrderRecord } from "@sunshine/shared/records";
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
  Label,
  Loading,
  SIGNABLE,
  Step,
  Steps,
  Thing,
  Tick,
  Words,
} from "@/parts/frame";
import { GrayRows } from "@/parts/opening";
import { Sheets } from "@/parts/sheet";
import { SignOrder } from "@/sign/sign-order";
import { isStopped, left, orderNow, story, UNCHECKED } from "@/words";

export const Route = createFileRoute("/orders/$id")({
  // A message leads here with the question already asked.
  validateSearch: z.object({ sign: z.literal(true).optional().catch(undefined) }),
  loader: ({ context: { client }, params: { id } }) => void client.prefetchQuery(queries.order(id)),
  component: Order,
});

const StateChip = ({ o, signed }: { o: OrderRecord; signed: boolean }) => (
  <Chip live>
    <Mark state={signed ? "sent" : o.state} />
    {signed ? "已签名，等引擎回复" : label("order", o.state)}
  </Chip>
);

function Order() {
  const { id } = Route.useParams();
  const { sign } = Route.useSearch();
  const move = Route.useNavigate();
  const sheet = (sign: true | undefined) => void move({ search: { sign }, replace: true });
  const { data, error } = useQuery({ ...queries.order(id), refetchInterval: 1500 });
  const board = useQuery(queries.board).data;
  const done = useQuery({ ...queries.orders(), enabled: false }).data;
  const me = useMe();
  const ask = useAsk();
  const go = useNavigate();
  if (error && !data) return <Failed error={error} />;
  const listed = board?.orders.find((o) => o.id === id) ?? done?.find((o) => o.id === id);
  if (!data || !me) {
    if (!listed) return <Loading title={`#${id}`} back="/orders" />;
    return (
      <>
        <Thing of="order" no={`#${id}`} title={titleOfOrder(listed.shown)} back="/orders">
          <Chips>
            <StateChip o={listed} signed={board?.signed.includes(id) ?? false} />
          </Chips>
          <GrayRows />
        </Thing>
      </>
    );
  }
  const { order: o, steps, signed } = data;
  const { shown } = o;
  const summary = summaryOf(shown);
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
      wish: { kind: "rejectOrder", target: o.id },
      done: `订单 #${o.id} 已拒绝`,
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
        title={titleOfOrder(shown)}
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
          <StateChip o={o} signed={signed} />
          {signable && (
            <Chip>
              剩 <Tick f={() => left(shown.expiresAt)} />
            </Chip>
          )}
          <Chip to={`/strategies/${o.strategy}`}>
            <span className="truncate">{shown.strategy}</span>
          </Chip>
          {data.version && <Chip dim>{numbered(data.version)}</Chip>}
          <Chip dim>
            {exchangeName(shown.capability)}，{shown.account}
          </Chip>
        </Chips>
        {now && (
          <p role="status" className="px-5 pt-5 text-[0.9375rem] text-info">
            {now}
            {o.state === "checking" && o.windowEnds && (
              <Tick
                f={() => {
                  const s = Math.ceil((Date.parse(o.windowEnds!) + 5000 - Date.now()) / 1000);
                  return s > 0 ? `，最多 ${s} 秒后有结论` : "，正在确认";
                }}
              />
            )}
          </p>
        )}
        <Label>{UNCHECKED}</Label>
        <Words>{o.why}</Words>
        <Facts
          list={[
            summary !== null && ["价格", priceOf(summary)],
            summary !== null && ["方式", summary.terms.join("；")],
            ...shown.estimate,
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
          {steps.toReversed().map((t) => {
            const [who, what] = story(t, owner);
            return <Step key={t.seq} who={who} what={what} at={t.at} />;
          })}
          <Step who={shown.strategy} what="提出这张单" at={o.createdAt} />
        </Steps>
      </Thing>
      {open && owner && !held && (
        <Act onClick={() => sheet(true)}>{o.state === "resign" ? "再签一次" : "签名下单"}</Act>
      )}
      <Sheets>{sign && owner && <SignOrder id={o.id} onClose={() => sheet(undefined)} />}</Sheets>
    </>
  );
}
