import { Mark } from "@sunshine/kit/mark";
import { label } from "@sunshine/shared/machine";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { queries, useMe } from "@/api";
import { Empty, Loading, Meta, Page } from "@/parts/page";
import { ago } from "@/words";

export const Route = createFileRoute("/notices")({ component: Notices });

const PAGES: [string, string][] = [
  ["/orders/", "看订单"],
  ["/orders", "看审批"],
  ["/versions/", "去审核"],
  ["/strategies/", "看日志"],
  ["/keys", "看密钥"],
];
/** The address a message ends with, as a link within the console. Where to sign leads to the
 * order here, which says whether it can still be signed. */
function Words({ text }: { text: string }) {
  const me = useMe();
  const at = text.search(/https?:\/\/\S+$/);
  if (!me || at < 0) return text;
  const url = text.slice(at);
  const to = url.startsWith(`${me.sign_origin}/#`)
    ? url.replace(`${me.sign_origin}/#`, "/orders/")
    : url.replace(me.origin, "");
  const word = PAGES.find(([start]) => to.startsWith(start))?.[1];
  const owner = me.role === "owner";
  const said = owner ? text.slice(0, at) : text.slice(0, at).replace("等你审核", "等管理员审核");
  return (
    <>
      {said}
      {word && (owner || !/^\/(keys|strategies)/.test(to)) && (
        <Link to={to as "/"} className="text-info underline-offset-4 hover:underline">
          {owner ? word : word.replace("去审核", "看版本")}
        </Link>
      )}
    </>
  );
}

function Notices() {
  const { data } = useQuery(queries.notices);
  const crumbs = [{ text: "通知" }];
  if (!data) return <Loading crumbs={crumbs} />;
  const shown = data.filter((n) => n.state !== "merged");
  return (
    <Page crumbs={crumbs}>
      {shown.map((n) => (
        <div
          key={n.id}
          className="flex min-h-11 items-start gap-3 border-b px-4 py-3 text-sm md:px-6"
        >
          {n.state !== "sent" && <Mark state={n.state} className="mt-1" />}
          <p className="min-w-0 flex-1 leading-6 break-words">
            <Words text={n.text} />
            {n.count > 1 && <Meta className="ml-2">{n.count} 次</Meta>}
          </p>
          <Meta className="leading-6">
            {n.state !== "sent" && `${label("notice", n.state)}，`}
            {ago(n.at)}
          </Meta>
        </div>
      ))}
      {!shown.length && <Empty>还没有通知</Empty>}
    </Page>
  );
}
