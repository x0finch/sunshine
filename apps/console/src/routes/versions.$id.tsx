import { Mark } from "@sunshine/kit/mark";
import { amount, decimals } from "@sunshine/shared/funds";
import { label } from "@sunshine/shared/machine";
import type { Manifest } from "@sunshine/shared/package";
import type { VersionPage } from "@sunshine/shared/views";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Ban, Bot, X } from "lucide-react";
import { useState } from "react";
import { queries, useOwner } from "@/api";
import { Code } from "@/parts/code";
import { useAsk } from "@/parts/confirm";
import { KeyPicker, NO_KEYS, useUsable } from "@/parts/keys";
import {
  Act,
  Chip,
  Chips,
  Facts,
  Failed,
  Item,
  Label,
  Loading,
  Parts,
  Row,
  Step,
  Steps,
  Thing,
} from "@/parts/frame";
import { ago, story, tone } from "@/words";

export const Route = createFileRoute("/versions/$id")({ component: Version });

function Version() {
  const { id } = Route.useParams();
  const { data, error } = useQuery(queries.version(id));
  if (error && !data) return <Failed error={error} />;
  if (!data) return <Loading title="版本" back="/orders" />;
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
      done: kind === "ban" ? "已禁用" : "已拒绝",
    });
  const mine = owner && (v.state === "submitted" || v.state === "retired");
  const back = strategy && v.state !== "submitted" ? `/strategies/${strategy.id}` : "/orders";
  return (
    <>
      <Thing
        of="code"
        no={`${name} 第 ${v.n} 版`}
        title={v.note}
        back={v.state === "submitted" ? "/orders" : venue ? "/orders" : back}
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
          <Chip live>
            <Mark state={v.state} />
            {label("package_version", v.state)}
          </Chip>
          <Chip>
            <Bot className="size-3.5" />
            {v.author}
          </Chip>
          <Chip dim>{venue ? "交易所包" : "策略包"}</Chip>
          {v.base && <Chip dim>改自 v{v.base.split("@")[1]}</Chip>}
          <Chip dim>{ago(v.created_at)}</Chip>
        </Chips>
        <Facts
          list={[
            v.result !== null &&
              !!strategy?.funds && [
                "运行结果",
                <span key="result" className={tone(v.result)}>
                  {amount(v.result, decimals(strategy.funds.now ?? 0), "+")} {strategy.funds.coin}
                </span>,
              ],
            v.dropped.length > 0 && [
              "参数",
              <span key="dropped" className="text-warning">
                {v.dropped.join("、")} 会变回默认值，因为现在的值超出了新范围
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
        {owner && !venue && v.state === "submitted" && (
          <KeyPicker venue={manifest.venue} trades={trades} value={keys} set={choose} />
        )}
        <Label>{against ? `和 v${against.id.split("@")[1]} 的差异` : "代码"}</Label>
        <div className="mx-3 pt-1">
          <Code files={files} before={against?.files ?? null} />
        </div>
        {venue && others.length > 0 && <Label>其他版本</Label>}
        {venue &&
          others.map((x) => (
            <Row
              key={x.id}
              to={`/versions/${encodeURIComponent(x.id)}`}
              dim
              title={x.note}
              under={
                <Parts>
                  <span>第 {x.n} 版</span>
                  <span>{label("package_version", x.state)}</span>
                </Parts>
              }
            />
          ))}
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
          <Act disabled={!!v.blocked || short} onClick={() => change("approve")}>
            {short ? "先选密钥" : "批准并切换"}
          </Act>
        ) : (
          <Act disabled={!!v.blocked} onClick={() => change("roll_back")}>
            回退到第 {v.n} 版
          </Act>
        ))}
    </>
  );
}
