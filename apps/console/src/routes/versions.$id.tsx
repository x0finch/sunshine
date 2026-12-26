import { Mark } from "@sunshine/kit/mark";
import { label } from "@sunshine/shared/machine";
import type { StrategyManifest } from "@sunshine/shared/package";
import type { VersionPage } from "@sunshine/shared/views";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Ban, Bot, X } from "lucide-react";
import { useState } from "react";
import { queries, useOwner } from "@/api";
import { Code } from "@/parts/code";
import { useAsk } from "@/parts/confirm";
import { KeyPicker, needed, NO_KEYS, useUsable } from "@/parts/keys";
import {
  Act,
  Chip,
  Chips,
  Facts,
  Failed,
  Item,
  Label,
  Loading,
  Step,
  Steps,
  Thing,
} from "@/parts/frame";
import { GrayRows } from "@/parts/opening";
import { ago, story } from "@/words";

export const Route = createFileRoute("/versions/$id")({
  loader: ({ context: { client }, params: { id } }) =>
    void client.prefetchQuery(queries.version(id)),
  component: Version,
});

const StateChip = ({ state }: { state: string }) => (
  <Chip live>
    <Mark state={state} />
    {label("package_version", state)}
  </Chip>
);

function Version() {
  const { id } = Route.useParams();
  const { data, error } = useQuery(queries.version(id));
  const waiting = useQuery(queries.board).data?.versions;
  const reviewed = useQuery({ ...queries.reviewed, enabled: false }).data;
  if (error && !data) return <Failed error={error} />;
  if (data) return <Shown key={id} data={data} />;
  const v = [...(waiting ?? []), ...(reviewed ?? [])].find((v) => v.id === id);
  if (!v) return <Loading title="版本" back="/orders" />;
  return (
    <Thing of="code" no={`${v.name} 第 ${v.n} 版`} title={v.note} back="/orders">
      <Chips>
        <StateChip state={v.state} />
      </Chips>
      <GrayRows />
    </Thing>
  );
}

function Shown({ data }: { data: VersionPage }) {
  const board = useQuery(queries.board).data;
  const owner = useOwner();
  const ask = useAsk();
  const { version: v, files, against, steps } = data;
  const strategy = board?.strategies.find((s) => s.id === v.package);
  const manifest = JSON.parse(files["manifest.json"]!) as StrategyManifest;
  const [chosen, choose] = useState<typeof NO_KEYS | null>(null);
  const picked = useUsable(chosen ?? strategy?.keys ?? NO_KEYS, owner);
  const { keys, missing } = needed(manifest, picked);
  const name = manifest.name;
  const change = (kind: "approve" | "roll_back") =>
    ask({
      title: `${kind === "approve" ? "批准并切换到" : "回退到"} ${name} v${v.n}？`,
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
      button: kind === "ban" ? "禁用" : "拒绝",
      danger: true,
      wish: { kind, target: v.id },
      done: `${name} v${v.n} ${kind === "ban" ? "已禁用" : "已拒绝"}`,
    });
  const mine = owner && (v.state === "submitted" || v.state === "retired");
  const back = strategy && v.state !== "submitted" ? `/strategies/${strategy.id}` : "/orders";
  return (
    <>
      <Thing
        of="code"
        no={`${name} 第 ${v.n} 版`}
        title={v.note}
        back={back}
        more={
          mine && (
            <Item
              icon={v.state === "submitted" ? X : Ban}
              danger
              onSelect={() => drop(v.state === "submitted" ? "reject_version" : "ban")}
            >
              {v.state === "submitted" ? "拒绝这个版本" : "禁用这个版本"}
            </Item>
          )
        }
      >
        <Chips>
          <StateChip state={v.state} />
          <Chip>
            <Bot className="size-3.5" />
            {v.author}
          </Chip>
          {v.base && <Chip dim>改自 v{v.base.split("@")[1]}</Chip>}
          <Chip dim>{ago(v.created_at)}</Chip>
        </Chips>
        <Facts
          list={[
            v.dropped.length > 0 && [
              "参数",
              <span key="dropped" className="text-warning">
                {v.dropped.join("、")} 会变回默认值，因为现在的值超出了新范围
              </span>,
            ],
            manifest.venue === "public" && [
              "读取网址",
              <span key="urls" className="break-all">
                {manifest.urls.map((url) => (
                  <span key={url} className="block">
                    {url}
                  </span>
                ))}
              </span>,
            ],
            v.blocked !== "" && [
              "切换",
              <span key="blocked" className="text-warning">
                {v.blocked}
              </span>,
            ],
          ]}
        />
        {owner && v.state === "submitted" && (
          <KeyPicker manifest={manifest} value={keys} set={choose} />
        )}
        <Label>{against ? `和 v${against.id.split("@")[1]} 的差异` : "代码"}</Label>
        <div className="mx-3 pt-1">
          <Code files={files} before={against?.files ?? null} />
        </div>
        <Steps>
          <Step who={v.author} did="提交了" what={`第 ${v.n} 版`} at={v.created_at} />
          {steps.map((t) => {
            const [who, what] = story(t, owner);
            return <Step key={t.seq} who={who} what={what} at={t.at} />;
          })}
        </Steps>
      </Thing>
      {mine &&
        (v.state === "submitted" ? (
          <Act disabled={!!v.blocked || !!missing} onClick={() => change("approve")}>
            {missing || "批准并切换"}
          </Act>
        ) : (
          <Act disabled={!!v.blocked} onClick={() => change("roll_back")}>
            回退到第 {v.n} 版
          </Act>
        ))}
    </>
  );
}
