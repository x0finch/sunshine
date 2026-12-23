import { label } from "@sunshine/shared/machine";
import type { NoticeRecord } from "@sunshine/shared/records";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { CheckCheck } from "lucide-react";
import { queries, useMe } from "@/api";
import { Empty, Item, Loading, Page, Parts, Row } from "@/parts/frame";
import { useSeen } from "@/parts/seen";
import { ago } from "@/words";

export const Route = createFileRoute("/notices")({ component: Notices });

const query = (path: string) => ({
  sign: path.endsWith("sign=true") || undefined,
  tab: new URL(path, location.origin).searchParams.get("tab") ?? undefined,
});

function Notices() {
  const { data } = useQuery(queries.notices);
  const strategies = useQuery(queries.board).data?.strategies ?? [];
  const me = useMe();
  const { fresh, see, seeAll } = useSeen();
  if (!data || !me) return <Loading title="通知" />;
  const owner = me.role === "owner";
  const shown = data.filter((n) => n.state !== "merged");
  const row = (n: NoticeRecord) => {
    const cut = n.text.search(/\s*https?:\/\/\S+$/);
    const url = cut < 0 ? "" : n.text.slice(cut).trim();
    const path = url.replace(me.origin, "");
    const said = (cut < 0 ? n.text : n.text.slice(0, cut)).replace(/[，。]$/, "");
    const text = owner ? said : said.replace("等你审核", "等管理员审核");
    const s = strategies.find((x) => text.startsWith(x.name));
    const open = path !== "" && (owner || !/^\/(keys|strategies)/.test(path));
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
        title={s ? text.slice(s.name.length).replace(/^[：，\s]+/, "") : text}
        under={
          <Parts>
            {s && <span>{s.name}</span>}
            {n.count > 1 && <span>{n.count} 次</span>}
            {n.state !== "sent" && <span className="text-warning">{label("notice", n.state)}</span>}
          </Parts>
        }
        end={ago(n.at)}
      />
    );
  };
  const unread = shown.filter(fresh);
  const read = shown.filter((n) => !fresh(n));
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
      {!shown.length && <Empty>还没有通知</Empty>}
    </Page>
  );
}
