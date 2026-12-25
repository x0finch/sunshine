import { titleOfOrder } from "@sunshine/venues/request";
import { label } from "@sunshine/shared/machine";
import type { OrderRecord } from "@sunshine/shared/records";
import type { Board } from "@sunshine/shared/views";
import { ago, left } from "@/words";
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
      end={open ? <Tick f={() => left(o.shown.expires_at)} /> : ago(o.created_at)}
    />
  );
}

export const VersionRow = ({ v }: { v: Board["versions"][number] }) => (
  <Row
    to={`/versions/${encodeURIComponent(v.id)}`}
    of="code"
    dim={v.state !== "submitted"}
    title={v.note}
    under={
      <Parts>
        <span>v{v.n}</span>
        <Long>{v.name}</Long>
        <span>{label("package_version", v.state)}</span>
      </Parts>
    }
    end={ago(v.created_at)}
  />
);
