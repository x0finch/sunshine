import { Mark } from "@sunshine/kit/mark";
import { label } from "@sunshine/shared/machine";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { queries, useMe } from "@/api";
import { Empty, Loading, Meta, Page } from "@/parts/page";
import { ago } from "@/words";

export const Route = createFileRoute("/notices")({ component: Notices });

/** The one address a message carries is where to sign; it is a link here too. */
function Words({ text }: { text: string }) {
  const sign = useMe()?.sign_origin;
  const at = sign ? text.indexOf(`${sign}/#`) : -1;
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <a href={text.slice(at)} className="text-info underline-offset-4 hover:underline">
        去签名
      </a>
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
          <Mark state={n.state === "sent" ? "active" : n.state} className="mt-1" />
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
      {!shown.length && <Empty>还没有通知。发到 Telegram 的每一条都会留在这里</Empty>}
    </Page>
  );
}
