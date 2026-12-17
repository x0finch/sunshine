// One strategy version under review, as Linear's issue page lays an issue out: the way back,
// the title and description, its properties, then its activity or its code, and the actions at
// the bottom. The route reads and checks everything; this only shows it.
import { StatefulButton, buttonVariants } from "@sunshine/ui/components/motion/button";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { Link } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import {
  ActivityList,
  Actions,
  BarLine,
  Crumbs,
  Mark,
  Prop,
  Props,
  Who,
} from "@/components/approval-parts";
import { CodeHosts } from "@/components/code-hosts";
import { CodeViewer } from "@/components/code-viewer";
import { Reject } from "@/components/reject";
import type { FileDiff } from "@/lib/code-diff";
import {
  versionBarLine,
  versionTone,
  versionWord,
  type Activity,
  type Holder,
  type VersionStage,
} from "@/lib/story";
import type { useAction } from "@/lib/use-action";

export interface VersionPageProps {
  /** What a person calls the strategy: its newest version's title. */
  name: string;
  hash: string;
  version: number | null;
  title: string;
  description: string;
  stage: VersionStage;
  agent: string;
  replaces: { hash: string; version: number } | null;
  overtakenBy: { hash: string; version: number } | null;
  /** Where it runs once enabled: the environment and the subaccount. */
  run: ReactNode | null;
  activity: Activity[];
  now: number;
  /** The code, file by file, and the file to open first; null for a version without code. */
  code: { files: FileDiff[] | null; first: string; note: string } | null;
  /** The hosts the code may send data to besides the venue; `added` since the approved version. */
  hosts: { name: string; added: boolean }[];
  /** Why it cannot be enabled, besides being closed by a newer version. */
  blocked: string[];
  /** Whether a request for it waits on the approvals list: only then may it be rejected. */
  rejectable: boolean;
  action: ReturnType<typeof useAction>;
  onReject: (reason: string) => Promise<void>;
  /** Nothing else waits for the human: said once they have acted. */
  nothingElse: boolean;
  /** The tab it opens on: its activity, unless asked for the code. */
  initialTab?: "activity" | "code";
  /** Who holds its enable: the supervisor for a data source; left out, the signing machine. */
  holder?: Holder;
  /** What else its manifest says, as property rows: a data source's kind, schedule and key. */
  facts?: { label: string; value: string }[];
  /** False for a data source that is handed no key. */
  holdsKey?: boolean;
  /** Undoes its enable while the supervisor holds it; the signer's hold is undone in Telegram. */
  onUndo?: () => Promise<void> | void;
}

const v = (n: number | null) => (n === null ? "" : `v${n}`);

export function VersionPage(p: VersionPageProps) {
  const [tab, setTab] = useState<"activity" | "code">(p.initialTab ?? "activity");
  const closed = p.stage.kind === "overtaken";
  const count = p.code?.files?.length ?? 0;
  return (
    <div className="flex flex-col gap-6">
      <Crumbs
        items={[
          { label: "审批", to: "/approvals", search: { tab: "strategies" } },
          { label: p.name },
          { label: v(p.version) || "版本" },
        ]}
      />
      <div className="flex flex-col gap-3">
        <h1
          className={
            closed ? "text-lg font-semibold text-muted-foreground" : "text-lg font-semibold"
          }
        >
          {p.title}
        </h1>
        {p.description !== "" && !closed && (
          <p className="text-sm leading-6 whitespace-pre-wrap text-muted-foreground">
            {p.description}
          </p>
        )}
      </div>
      <Props>
        <Prop label="状态">
          <Mark tone={versionTone(p.stage)} />
          {closed ? "已被取代" : versionWord(p.stage, p.holder)}
        </Prop>
        {(p.facts ?? []).map((f) => (
          <Prop key={f.label} label={f.label}>
            {f.value}
          </Prop>
        ))}
        {closed && p.overtakenBy !== null && (
          <Prop label="取代它">
            <VersionLink hash={p.overtakenBy.hash} version={p.overtakenBy.version} />
          </Prop>
        )}
        <Prop label="提交">
          <Who actor="agent" name={p.agent} className="size-5" />
          {p.agent}
        </Prop>
        {!closed && p.replaces !== null && (
          <Prop label="取代">
            <VersionLink hash={p.replaces.hash} version={p.replaces.version} />
          </Prop>
        )}
        {p.run !== null && <Prop label="运行">{p.run}</Prop>}
      </Props>
      {closed && <p className="text-sm text-muted-foreground">只能查看，不能启用。</p>}
      <CodeHosts hosts={p.hosts} holdsKey={p.holdsKey} />

      {p.code === null ? (
        <ActivityList items={p.activity} now={p.now} />
      ) : (
        <div className="flex flex-col gap-6">
          <Tabs value={tab} onValueChange={(t) => setTab(t as "activity" | "code")}>
            <TabsList aria-label="版本内容">
              <TabsTrigger value="activity">经过</TabsTrigger>
              <TabsTrigger value="code">
                代码
                <span className="ml-1.5 text-muted-foreground">{`${count} 个文件`}</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {tab === "activity" ? (
            <ActivityList items={p.activity} now={p.now} />
          ) : p.code.files === null ? (
            <p className="text-sm text-destructive">无法显示策略代码</p>
          ) : (
            <div className="flex flex-col gap-3">
              <p className="text-xs text-muted-foreground">{p.code.note}</p>
              <CodeViewer label="策略文件" first={p.code.first} files={p.code.files} />
            </div>
          )}
        </div>
      )}
      <VersionActions {...p} />
    </div>
  );
}

function VersionLink(props: { hash: string; version: number }) {
  return (
    <Link
      to="/manifest/$hash"
      params={{ hash: props.hash }}
      className="font-medium underline-offset-4 hover:underline"
    >
      {`v${props.version} ›`}
    </Link>
  );
}

/** What the human can do now, at the bottom: act while it waits, then follow it. */
function VersionActions(p: VersionPageProps) {
  const s = p.stage;
  const back = (
    <Link
      to="/approvals"
      search={{ tab: "strategies" }}
      className={buttonVariants({ variant: "secondary" })}
    >
      回到审批
    </Link>
  );
  // A version not running and not closed may be enabled again: after a take-off, or after the
  // signer refused or the human undid an enable of it. The signer checks the new enable afresh.
  const again =
    p.blocked.length === 0 && p.overtakenBy === null ? (
      <Link
        to="/manifest/$hash/enable"
        params={{ hash: p.hash }}
        className={buttonVariants({ variant: "secondary" })}
      >
        再次启用
      </Link>
    ) : null;
  const after = (said: string) =>
    p.nothingElse ? <BarLine action={back}>{`${said}没有别的等你处理。`}</BarLine> : null;
  let body: ReactNode = null;
  if (s.kind === "waiting") {
    body = (
      <>
        {p.blocked.length > 0 && (
          <ul className="flex flex-col gap-2 text-sm text-destructive">
            {p.blocked.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )}
        <div className="flex gap-3">
          {p.rejectable && (
            <Reject
              title={`拒绝 ${v(p.version)}`.trim()}
              action={p.action}
              send={p.onReject}
              className="flex-1"
              size="lg"
            />
          )}
          {p.blocked.length === 0 && (
            <Link
              to="/manifest/$hash/enable"
              params={{ hash: p.hash }}
              className={buttonVariants({ size: "lg", className: "flex-[2]" })}
            >
              启用
            </Link>
          )}
        </div>
      </>
    );
  } else if (s.kind === "held") {
    body = (
      <BarLine
        action={
          p.onUndo === undefined ? undefined : (
            <StatefulButton
              variant="secondary"
              {...p.action.button("undo")}
              onClick={() => void p.onUndo?.()}
            >
              撤销
            </StatefulButton>
          )
        }
      >
        {versionBarLine(s, p.holder)}
      </BarLine>
    );
  } else if (s.kind === "signing" || s.kind === "starting" || s.kind === "restarting") {
    body = <BarLine>{versionBarLine(s, p.holder)}</BarLine>;
  } else if (s.kind === "live") {
    body = after("已上线。") ?? <BarLine action={back}>已上线。</BarLine>;
  } else if (s.kind === "rejected") {
    body = after("已拒绝。") ?? (
      <BarLine action={back}>{`已拒绝，${p.agent} 会看到理由。`}</BarLine>
    );
  } else if (s.kind === "refused") {
    body = <BarLine action={again}>{versionBarLine(s, p.holder)}</BarLine>;
  } else if (s.kind === "off") {
    body = <BarLine action={again}>现在没有运行。</BarLine>;
  }
  if (body === null) return null;
  return (
    <Actions>
      {body}
      {p.action.errorOf("undo") && (
        <p className="text-sm text-destructive">{p.action.errorOf("undo")}</p>
      )}
    </Actions>
  );
}
