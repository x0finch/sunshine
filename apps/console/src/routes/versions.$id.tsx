import { Button } from "@sunshine/kit/button";
import { Mark } from "@sunshine/kit/mark";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { structuredPatch } from "diff";
import { Fingerprint } from "lucide-react";
import { useMemo } from "react";
import { queries, useOwner } from "@/api";
import { useAsk } from "@/parts/confirm";
import { Failed, Loading, Meta, Page, Prop, Section, Step } from "@/parts/page";
import { ago, money, story, tone } from "@/words";

export const Route = createFileRoute("/versions/$id")({ component: Version });

const FILES: Record<string, string> = {
  "strategy.py": "策略代码",
  "venue.py": "交易所代码",
  "manifest.json": "参数、指令和状态",
  "ui.json": "页面",
};

function Diff({ from, to }: { from: string; to: string }) {
  const hunks = useMemo(
    () => structuredPatch("a", "b", from, to, "", "", { context: 3 }).hunks,
    [from, to],
  );
  return (
    <pre className="max-h-[32rem] overflow-auto rounded-lg border bg-card py-2 font-mono text-xs leading-6">
      {hunks.map((h, i) => (
        <div key={h.newStart} className="min-w-max">
          {i > 0 && <div className="px-3 text-muted-foreground">…</div>}
          {h.lines.map((l, k) => (
            <div
              key={`${h.newStart}-${k}`}
              className={cn(
                "px-3 whitespace-pre",
                l[0] === "+" && "bg-gain/10 text-gain",
                l[0] === "-" && "bg-loss/10 text-loss",
              )}
            >
              {l}
            </div>
          ))}
        </div>
      ))}
    </pre>
  );
}

function Version() {
  const { id } = Route.useParams();
  const { data, error } = useQuery(queries.version(id));
  const board = useQuery(queries.board).data;
  const owner = useOwner();
  const ask = useAsk();
  if (error && !data) return <Failed error={error} />;
  if (!data) return <Loading crumbs={[{ text: "审批", to: "/orders" }, { text: id }]} />;
  const { version: v, files, against, steps } = data;
  const strategy = board?.strategies.find((s) => s.id === v.package);
  const manifest = JSON.parse(files["manifest.json"]!) as { name: string };
  const venue = v.type === "venue";
  const name = manifest.name;
  const change = (kind: "approve" | "roll_back") =>
    ask({
      title: `${kind === "approve" ? "批准并切换到" : "回退到"} ${name} v${v.n}？`,
      text: venue
        ? "批准后马上用于实盘。它决定订单怎么写、最大亏损怎么算，请看清代码。"
        : strategy
          ? `现在是 v${strategy.version.split("@")[1]}。切换后，旧版本提的、还没签名的单会作废。`
          : "批准后马上开始运行。",
      button: kind === "approve" ? "批准" : "回退",
      wish: { kind, target: v.id, hash: v.hash },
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
  const changed = Object.keys(files).filter((f) => files[f] !== against?.files[f]);
  return (
    <Page
      crumbs={[
        strategy
          ? { text: strategy.name, to: `/strategies/${strategy.id}` }
          : { text: "审批", to: "/orders" },
        { text: `${strategy ? "" : `${name} `}v${v.n}` },
      ]}
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-8 px-4 py-6 max-md:pb-24 md:px-8 md:py-10">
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
        </div>
        {steps.length > 0 && (
          <Section title="经过">
            <ol className="flex flex-col">
              {steps.map((t) => {
                const [who, what] = story(t);
                return <Step key={t.seq} who={who} what={what} state={t.to} at={t.at} />;
              })}
            </ol>
          </Section>
        )}
        {changed.map((f) => (
          <Section
            key={f}
            title={`${FILES[f] ?? f}${against ? `，和 v${against.id.split("@")[1]} 的差异` : ""}`}
          >
            <Diff from={against?.files[f] ?? ""} to={files[f]!} />
          </Section>
        ))}
        {owner && (v.state === "submitted" || v.state === "retired") && (
          <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-10 flex gap-2 border-t bg-background px-4 py-3 *:last:flex-[2] max-md:*:flex-1 md:sticky md:bottom-0 md:px-0 md:*:last:flex-none">
            {v.state === "submitted" ? (
              <>
                <Button variant="outline" size="lg" onClick={() => drop("reject_version")}>
                  拒绝
                </Button>
                <Button size="lg" disabled={!!v.blocked} onClick={() => change("approve")}>
                  <Fingerprint data-icon="inline-start" />
                  批准并切换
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
