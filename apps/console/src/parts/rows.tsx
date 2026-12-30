import { cn } from "@sunshine/kit/utils";
import { amount, decimalsOf } from "@sunshine/shared/funds";
import { titleOfOrder } from "@sunshine/capabilities/sign";
import { label } from "@sunshine/shared/machine";
import { numbered } from "@sunshine/shared/versions";
import type { OrderRecord } from "@sunshine/shared/records";
import type { Board } from "@sunshine/shared/views";
import { ago, left, tone } from "@/words";
import { Long, Parts, Row, SIGNABLE, Tick } from "./frame";

/** Nothing more comes of it. */
export const OVER: readonly string[] = ["filled", "unfilled", "rejected", "void"];
/** An order; whose it is, only where that is not plain. */
export function OrderRow(p: { order: OrderRecord; name?: string; signed: boolean }) {
  const { order: o } = p;
  const open = SIGNABLE.includes(o.state) && !p.signed;
  const done = OVER.includes(o.state);
  return (
    <Row
      to={`/orders/${o.id}`}
      dim={done}
      of="order"
      title={titleOfOrder(o.shown)}
      under={
        <Parts>
          <span>#{o.id}</span>
          {p.name && <Long>{p.name}</Long>}
          <span>{p.signed ? "已签名" : label("order", o.state)}</span>
        </Parts>
      }
      end={open ? <Tick f={() => left(o.shown.expiresAt)} /> : ago(o.createdAt)}
    />
  );
}

/** What the funds did while a version was in use. More or less, not won or lost: what the owner put in
 * or took out is in it. */
export const Moved = ({ n, funds }: { n: number; funds: { now: number | null; coin: string } }) =>
  n === 0 ? (
    <span>资金没有变</span>
  ) : (
    <span>
      资金{n < 0 ? "少了" : "多了"}{" "}
      <span className={cn("tabular-nums", tone(n))}>
        {amount(Math.abs(n), decimalsOf(n, funds.now ?? 0))} {funds.coin}
      </span>
    </span>
  );

export const VersionRow = ({ v }: { v: Board["versions"][number] }) => (
  <Row
    to={`/versions/${encodeURIComponent(v.id)}`}
    of="code"
    dim={v.state !== "submitted"}
    title={v.note}
    under={
      <Parts>
        <span>{numbered(v)}</span>
        <Long>{v.name}</Long>
        <span>{label("packageVersion", v.state)}</span>
      </Parts>
    }
    end={ago(v.createdAt)}
  />
);
