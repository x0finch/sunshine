import { Button } from "@sunshine/kit/button";
import { Mark } from "@sunshine/kit/mark";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import type { Manifest } from "@sunshine/shared/package";
import type { VersionPage } from "@sunshine/shared/views";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Fingerprint } from "lucide-react";
import { useState } from "react";
import { queries, useOwner } from "@/api";
import { Code } from "@/parts/code";
import { useAsk } from "@/parts/confirm";
import { KeyPicker, NO_KEYS, useUsable } from "@/parts/keys";
import { Failed, Loading, Meta, Page, Prop, row, Section, Step } from "@/parts/page";
import { ago, money, story, tone } from "@/words";

export const Route = createFileRoute("/versions/$id")({ component: Version });

function Version() {
  const { id } = Route.useParams();
  const { data, error } = useQuery(queries.version(id));
  if (error && !data) return <Failed error={error} />;
  if (!data) return <Loading crumbs={[{ text: "审批", to: "/orders" }, { text: id }]} />;
  return <Shown key={id} data={data} />;
}

function Shown({ data }: { data: VersionPage }) {
  const board = useQuery(queries.board).data;
  const owner = useOwner();
  const ask = useAsk();
  const { version: v, files, against, steps, others } = data;
  const strategy = board?.strategies.find((s) => s.id === v.package);
  const manifest = JSON.parse(files["manifest.json"]!) as Manifest;
  const venue = manifest.type === "venue";
  const trades = !venue && manifest.trades;
  const [chosen, choose] = useState<typeof NO_KEYS | null>(null);
  const picked = venue
    ? NO_KEYS
    : (chosen ?? { ...(strategy?.keys ?? NO_KEYS), ...(trades ? {} : { trade: null }) });
  const keys = useUsable(picked, owner);
  const short = trades && !(keys.trade && keys.read);
  const name = manifest.name;
  const change = (kind: "approve" | "roll_back") =>
    ask({
      title: `${kind === "approve" ? "批准并切换到" : "回退到"} ${name} v${v.n}？`,
      text: venue
        ? "它马上生效，所有还没签名的单会作废。它决定订单怎么写、最大亏损怎么算，请看清代码。"
        : strategy
          ? `现在是 v${strategy.version.split("@")[1]}。切换后，旧版本提的、还没签名的单会作废。`
          : "批准后马上开始运行。",
      button: kind === "approve" ? "批准" : "回退",
      wish:
        kind === "approve"
          ? { kind, target: v.id, hash: v.hash, keys }
          : { kind, target: v.id, hash: v.hash },
      done: `${name} v${v.n} 已生效`,
    });
  const drop = (kind: "reject_version" | "ban") =>
    ask({
      title: `${kind === "ban" ? "禁用" : "拒绝"} ${name} v${v.n}？`,
      text: kind === "ban" ? "以后不能再回退到它。" : "它不会上线，提交的 Agent 会看到。",
      button: kind === "ban" ? "禁用" : "拒绝",
      danger: true,
      wish: { kind, target: v.id },
      done: kind === "ban" ? "已禁用" : "已拒绝",
    });
  return (
    <Page
      crumbs={[
        strategy && v.state !== "submitted"
          ? { text: strategy.name, to: `/strategies/${strategy.id}` }
          : { text: "审批", to: "/orders" },
        { text: `${strategy && v.state !== "submitted" ? "" : `${name} `}v${v.n}` },
      ]}
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-8 px-4 py-6 max-md:pb-24 md:px-8 md:py-10">
        <h2 className="text-xl font-semibold text-balance md:text-2xl">{v.note}</h2>
        <div className="flex flex-col">
          <Prop label="状态">
            <Mark state={v.state} />
            {label("package_version", v.state)}
          </Prop>
          <Prop label="类型">{venue ? "交易所包" : "策略包"}</Prop>
          <Prop label="提交者">
            {v.author}
            <Meta>{ago(v.created_at)}</Meta>
          </Prop>
          {v.base && <Prop label="基于">v{v.base.split("@")[1]}</Prop>}
          {v.result !== null && (
            <Prop label="运行结果">
              <span className={tone(v.result)}>{money(v.result)}</span>
            </Prop>
          )}
          {v.dropped.length > 0 && (
            <Prop label="参数">
              <span className="text-warning">
                {v.dropped.join("、")} 会变回默认值，因为现在的值超出了新范围
              </span>
            </Prop>
          )}
          {v.blocked && (
            <Prop label="切换">
              <span className="text-warning">{v.blocked}</span>
            </Prop>
          )}
          {owner && !venue && v.state === "submitted" && (
            <KeyPicker venue={manifest.venue} trades={trades} value={keys} set={choose} />
          )}
        </div>
        <Section title={against ? `和 v${against.id.split("@")[1]} 的差异` : "代码"}>
          <Code files={files} before={against?.files ?? null} />
        </Section>
        {steps.length > 0 && (
          <Section title="经过">
            <ol className="flex flex-col">
              {steps.map((t) => {
                const [who, what] = story(t, owner);
                return <Step key={t.seq} who={who} what={what} state={t.to} at={t.at} />;
              })}
            </ol>
          </Section>
        )}
        {venue && others.length > 0 && (
          <Section title="其他版本">
            <div>
              {others.map((x) => (
                <Link
                  key={x.id}
                  to="/versions/$id"
                  params={{ id: x.id }}
                  className={cn(row, "rounded-full px-3! md:px-3!")}
                >
                  <Meta>v{x.n}</Meta>
                  <Mark state={x.state} />
                  <span className="min-w-0 flex-1 truncate">{x.note}</span>
                  <Meta>{label("package_version", x.state)}</Meta>
                </Link>
              ))}
            </div>
          </Section>
        )}
        {owner && (v.state === "submitted" || v.state === "retired") && (
          <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-10 flex gap-2 border-t bg-background px-4 py-3 *:last:flex-[2] max-md:*:flex-1 md:sticky md:bottom-0 md:px-0 md:*:last:flex-none">
            {v.state === "submitted" ? (
              <>
                <Button variant="outline" size="lg" onClick={() => drop("reject_version")}>
                  拒绝
                </Button>
                <Button size="lg" disabled={!!v.blocked || short} onClick={() => change("approve")}>
                  <Fingerprint data-icon="inline-start" />
                  {short ? "先选密钥" : "批准并切换"}
                </Button>
              </>
            ) : (
              <>
                <Button variant="outline" size="lg" onClick={() => drop("ban")}>
                  禁用
                </Button>
                <Button size="lg" disabled={!!v.blocked} onClick={() => change("roll_back")}>
                  <Fingerprint data-icon="inline-start" />
                  回退到 v{v.n}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </Page>
  );
}
