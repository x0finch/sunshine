import { label } from "@sunshine/shared/machine";
import type { NoticeRecord } from "@sunshine/shared/records";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { CheckCheck } from "lucide-react";
import { queries, useMe } from "@/api";
import { Empty, Item, Loading, Page, Row } from "@/parts/frame";
import { useSeen } from "@/parts/seen";
import { ago } from "@/words";

export const Route = createFileRoute("/notices")({ component: Notices });

const query = (path: string) => Object.fromEntries(new URL(path, location.origin).searchParams);

function Notices() {
  const { data } = useQuery(queries.notices);
  const me = useMe();
  const { fresh, see, seeAll } = useSeen();
  if (!data || !me) return <Loading title="通知" />;
  const owner = me.role === "owner";
  const row = (n: NoticeRecord) => {
    const { what, of, lines, quote, open: more } = n.message;
    const path = more?.path ?? "";
    const open = path !== "" && (owner || !/^\/(keys|strategies)/.test(path));
    const rest = [...lines, quote?.text].filter(Boolean).join("，");
    const dim = !fresh(n);
    return (
      <Row
        key={n.id}
        {...(open && { to: path.split("?")[0], search: query(path) })}
        onClick={() => see(n.id)}
        of={n.topic}
        fresh={!dim}
        dim={dim}
        whole
        title={[of, what].filter(Boolean).join(" ")}
        aside={<span className="shrink-0 text-[0.8125rem] font-normal text-dim">{ago(n.at)}</span>}
        under={rest}
        end={
          (n.count > 1 || n.state !== "sent") && (
            <span className="flex gap-2">
              {n.count > 1 && <span>{n.count} 次</span>}
              {n.state !== "sent" && (
                <span className="text-warning">{label("notice", n.state)}</span>
              )}
            </span>
          )
        }
      />
    );
  };
  const unread = data.filter(fresh);
  const read = data.filter((n) => !fresh(n));
  return (
    <Page
      title="通知"
      more={
        <Item icon={CheckCheck} onSelect={seeAll}>
          全部标为已读
        </Item>
      }
    >
      {unread.map(row)}
      {unread.length > 0 && read.length > 0 && (
        <div className="flex items-center gap-3 px-5 py-3 text-xs text-dim">
          <i className="h-px flex-1 bg-border" />
          以下已读
          <i className="h-px flex-1 bg-border" />
        </div>
      )}
      {read.map(row)}
      {!data.length && <Empty>还没有通知</Empty>}
    </Page>
  );
}
