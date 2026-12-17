import { Button, StatefulButton, buttonVariants } from "@sunshine/ui/components/motion/button";
import { NotificationStack } from "@sunshine/ui/components/motion/notification-stack";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { cn } from "@sunshine/ui/lib/utils";
import { AlertTriangle, CircleAlert, Fingerprint, Plus } from "@sunshine/ui/icons";
import { Link, createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Badge, type Tone } from "@/components/badge";
import { Parts } from "@/components/parts";
import { Dialog, DialogView } from "@/components/dialog";
import { Empty, PageHead } from "@/components/page";
import { MenuItem, MenuSeparator, RowMenu } from "@/components/row-menu";
import { Row, Rows } from "@/components/rows";
import { SidePanel } from "@/components/side-panel";
import { SignerLine } from "@/components/signer-line";
import { Subaccount } from "@/components/subaccount";
import { ABOVE, Muted, PHONE, RowOpen, Table, Td, Tr } from "@/components/table";
import { TakeOffView, approvedOf, canTakeOff, holds, sendTakeOff } from "@/components/take-off";
import { TemplateFormView } from "@/components/template-form";
import { agentLabel } from "@/lib/enable-row";
import { isSource, KIND, modeOf, readKeyWord, scheduleText } from "@/lib/manifest";
import { ENV_LABEL } from "@/lib/env";
import { buildSignerResume, type Resume } from "@/lib/resume";
import {
  listAgentStrategies,
  listResumable,
  listSubaccountNames,
  listStrategies,
  submitResume,
  type Json,
} from "@/lib/server/console-fns";
import type { AgentStrategy } from "@/lib/server/manifests";
import { versionLabel } from "@/lib/review";
import { shortCode } from "@/lib/short-code";
import { strategyList, takingOff } from "@/lib/strategy-lists";
import { SIGNER_LABEL } from "@/lib/health";
import { lifecycleText, TONE } from "@/lib/lifecycle";
import { passkeyOver, useAction } from "@/lib/use-action";
import { head } from "@/lib/titles";

type Tab = "running" | "saved" | "retired";
const TABS: readonly Tab[] = ["running", "saved", "retired"];

export const Route = createFileRoute("/_authed/strategies")({
  // The list on show is in the address, so a reload, the back button and a shared link keep it.
  validateSearch: (q: Record<string, unknown>): { tab?: Tab } =>
    TABS.includes(q.tab as Tab) && q.tab !== "running" ? { tab: q.tab as Tab } : {},
  loader: async () => {
    const [all, agents, resumable, names] = await Promise.all([
      listStrategies(),
      listAgentStrategies(),
      listResumable(),
      // Names are labels only: without them the uids still show.
      listSubaccountNames().catch(() => null),
    ]);
    // Rows of the retired version 1 path, and agent strategies registered with a retired
    // manifest format: they can no longer run and are only listed.
    const retired = all.filter(
      (s) => s.kind === "rule" || s.legacy === true,
    ) as unknown as RetiredRow[];
    return {
      retired,
      agents: agents.filter((a) => a.strategy.legacy !== true),
      resumable,
      names,
    };
  },
  head,
  component: Strategies,
});

interface RetiredRow {
  id: string;
  subaccount: string | null;
  config: Record<string, unknown> | null;
}

type Resumable = Awaited<ReturnType<typeof listResumable>>;

type Open =
  | { view: "template" }
  | { view: "off"; a: AgentStrategy }
  | {
      view: "resume";
      key: string;
      name: string;
      state: string;
      tone: Tone;
      reason: string;
      button: string;
      build: () => Promise<Resume>;
    }
  | { view: "tightened"; rows: TightenedRow[] }
  | { view: "sent"; title: string; code: string; rows: [string, string][] };

/** What the signer has tightened, and the resume a human can sign for it. */
interface TightenedRow {
  key: string;
  name: string;
  word: string;
  tone: Tone;
  reason: string;
  button: string | null;
  open: Extract<Open, { view: "resume" }> | null;
}

/**
 * What the signer has tightened, with the reason it gave. Only a human's passkey moves it back;
 * the dialog names the reason the page shows, so a resume signed for an older one is refused.
 * The engine keeps no trading state of its own.
 */
function tightenedRows(resumable: Resumable): TightenedRow[] {
  const { signer } = resumable;
  const rows: TightenedRow[] = [
    ...(signer?.state === "tighten_only"
      ? [
          {
            key: "resume-signer",
            name: "签名机",
            word: SIGNER_LABEL.tighten_only,
            tone: "warning" as Tone,
            reason: signer.reason,
            button: "恢复签名机",
            open: {
              view: "resume" as const,
              key: "resume-signer",
              name: "签名机",
              state: SIGNER_LABEL.tighten_only,
              tone: "warning" as Tone,
              reason: signer.reason,
              button: "用通行密钥恢复签名机",
              build: () => buildSignerResume(signer.reason),
            },
          },
        ]
      : []),
    ...(signer?.state === "halted"
      ? [
          {
            key: "signer-halted",
            name: "签名机",
            word: SIGNER_LABEL.halted,
            tone: "danger" as Tone,
            reason: `${signer.reason}，回执链不一致，不能在此恢复：先停签名机，修复回执链后再启动`,
            button: null,
            open: null,
          },
        ]
      : []),
  ];
  // Halted first: the stack shows only its first cards, and those are the ones to see.
  return rows.sort((a, b) => Number(b.tone === "danger") - Number(a.tone === "danger"));
}

function TightenedMark(props: { tone: Tone }) {
  return props.tone === "danger" ? (
    <CircleAlert size={16} className="shrink-0 text-neg" aria-hidden />
  ) : (
    <AlertTriangle size={16} className="shrink-0 text-warn" aria-hidden />
  );
}

/**
 * The tightened states as one stack at the top of the page: it fans out on hover, focus or tap,
 * and a second activation lists them with their resume buttons in a dialog. The stack is a
 * single button, so the buttons cannot sit on its cards.
 */
function Tightened(props: { rows: TightenedRow[]; onOpen: () => void }) {
  if (props.rows.length === 0) return null;
  const danger = props.rows.some((r) => r.tone === "danger");
  return (
    // Above the list's rows, which lift their own content to z-10 for the hover background.
    <section aria-label="交易状态" className="relative z-20 -mx-3 -my-3">
      <NotificationStack
        items={props.rows.map((r) => ({
          id: r.key,
          title: (
            <span className="flex min-w-0 items-center gap-2">
              <TightenedMark tone={r.tone} />
              <span className="truncate">{r.name}</span>
            </span>
          ),
          description: <span className="line-clamp-2 break-words">{r.reason}</span>,
          trailing: <Badge tone={r.tone}>{r.word}</Badge>,
        }))}
        onViewAll={props.onOpen}
        labels={{
          collapsedLabel: "交易状态",
          expandedLabel: "查看并恢复",
          collapsedAria: "交易状态：{count} 项已收紧，展开",
          expandedAria: "交易状态：{count} 项已收紧，{label}",
        }}
        // beUI anchors the fanned-out list to the stack's foot, so it grows upwards; at the top of
        // the page that runs off the screen. Anchored to its head instead, it opens over the list.
        className="max-w-none sm:max-w-md [&>span:last-child]:top-0 [&>span:last-child]:bottom-auto"
        classNames={{
          title: "text-sm",
          count: cn(
            danger ? "bg-neg dark:bg-neg" : "bg-warn dark:bg-warn",
            "text-background shadow-none",
          ),
        }}
      />
    </section>
  );
}

function TightenedView(props: {
  rows: TightenedRow[];
  onResume: (o: Open) => void;
  onClose: () => void;
}) {
  return (
    <DialogView title="交易状态" actions={<Button onClick={props.onClose}>完成</Button>}>
      <ul className="flex flex-col gap-5">
        {props.rows.map((r) => (
          <li key={r.key} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
            <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
              <div className="flex min-w-0 items-center gap-2">
                <TightenedMark tone={r.tone} />
                <span className="truncate font-medium">{r.name}</span>
                <Badge tone={r.tone}>{r.word}</Badge>
              </div>
              <p className="pl-6 text-sm break-words text-muted-foreground">{r.reason}</p>
            </div>
            {r.open !== null && (
              <Button
                variant="secondary"
                size="sm"
                className="ml-6"
                onClick={() => props.onResume(r.open!)}
              >
                {r.button}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </DialogView>
  );
}

const COLS = "minmax(0,1.4fr) 3rem minmax(0,1.3fr) minmax(0,1fr) 10rem 2rem";

function StrategyTable(props: {
  label: string;
  agents: AgentStrategy[];
  names: Record<string, string> | null;
  onOpen: (id: string) => void;
  onTakeOff: (a: AgentStrategy) => void;
}) {
  const navigate = useNavigate();
  return (
    <Table label={props.label} cols={COLS} head={["名称", "模式", "子账户", "提交者", "状态", ""]}>
      {props.agents.map((a) => {
        const s = a.strategy;
        const m = approvedOf(a);
        const mode = s.source === true ? KIND.source : m === null ? "—" : modeOf(m);
        const uid = s.subaccountUid ?? null;
        const approved = s.approvedManifest;
        return (
          <Tr key={s.id}>
            <Td className={PHONE.title}>
              <RowOpen onOpen={() => props.onOpen(s.id)}>{s.name ?? s.id}</RowOpen>
            </Td>
            <Td className={PHONE.hidden}>
              <Muted>{mode}</Muted>
            </Td>
            <Td className={PHONE.hidden}>
              {uid === null ? (
                <Muted>—</Muted>
              ) : (
                <span className="truncate" title={uid}>
                  <Subaccount uid={uid} names={props.names} />
                </span>
              )}
            </Td>
            <Td className={PHONE.hidden}>
              <Muted>{agentLabel(a.agentName)}</Muted>
            </Td>
            <Td className={`${PHONE.meta} ${PHONE.only}`}>
              {uid === null ? (
                <Muted>
                  {/* A data source with no key has no subaccount to stand beside its kind. */}
                  {s.source === true ? (
                    <Parts>{[mode, agentLabel(a.agentName)]}</Parts>
                  ) : (
                    agentLabel(a.agentName)
                  )}
                </Muted>
              ) : (
                <Muted>
                  <Parts>
                    {[
                      mode,
                      <span key="uid" className="font-mono">
                        {uid}
                      </span>,
                    ]}
                  </Parts>
                </Muted>
              )}
            </Td>
            <Td className={PHONE.side}>
              <Badge tone={TONE[s.state.state]}>{lifecycleText(s.state)}</Badge>
            </Td>
            <Td className={`${PHONE.hidden} ${ABOVE} justify-end`}>
              {approved !== null && (
                <RowMenu label={`${s.name ?? s.id} 的操作`}>
                  <MenuItem
                    onSelect={() =>
                      void navigate({ to: "/manifest/$hash", params: { hash: approved } })
                    }
                  >
                    查看{s.source === true ? KIND.source : KIND.strategy}描述
                  </MenuItem>
                  {canTakeOff(a) && (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        tone="destructive"
                        disabled={holds(a) || takingOff(a.strategy)}
                        onSelect={() => props.onTakeOff(a)}
                      >
                        {takingOff(a.strategy) ? "下线已发出" : "下线"}
                      </MenuItem>
                    </>
                  )}
                </RowMenu>
              )}
            </Td>
          </Tr>
        );
      })}
    </Table>
  );
}

function RetiredTable(props: { rows: RetiredRow[] }) {
  return (
    <Table
      label="旧版"
      cols="minmax(0,1.4fr) minmax(0,1fr) minmax(0,1.4fr) 10rem"
      head={["名称", "子账户", "参数文件", "状态"]}
    >
      {props.rows.map((s) => (
        <Tr key={s.id}>
          <Td className={PHONE.title}>
            <span className="truncate font-medium max-lg:text-base">{s.id}</span>
          </Td>
          <Td className={PHONE.hidden}>
            <Muted>{s.subaccount ?? "—"}</Muted>
          </Td>
          <Td className={PHONE.meta}>
            <Muted mono>
              {typeof s.config?.settings_file === "string" ? s.config.settings_file : "—"}
            </Muted>
          </Td>
          <Td className={PHONE.side}>
            <Badge>已停用（旧版）</Badge>
          </Td>
        </Tr>
      ))}
    </Table>
  );
}

/** One strategy in full, from the right: what it is, where it trades and on which subaccount. */
function StrategyPanel(props: {
  a: AgentStrategy | null;
  names: Record<string, string> | null;
  onClose: () => void;
  onTakeOff: (a: AgentStrategy) => void;
}) {
  const a = props.a;
  const s = a?.strategy;
  const m = a === null ? null : approvedOf(a);
  return (
    <SidePanel
      open={a !== null}
      onClose={props.onClose}
      title={s === undefined ? "" : (s.name ?? s.id)}
      badge={s !== undefined && <Badge tone={TONE[s.state.state]}>{lifecycleText(s.state)}</Badge>}
      actions={
        a !== null && s !== undefined && s.approvedManifest !== null ? (
          <>
            <Link
              to="/manifest/$hash"
              params={{ hash: s.approvedManifest }}
              className={buttonVariants({ variant: "secondary", className: "whitespace-nowrap" })}
            >
              查看{s.source === true ? KIND.source : KIND.strategy}描述
            </Link>
            {canTakeOff(a) && (
              <Button
                variant="destructive"
                disabled={holds(a) || takingOff(a.strategy)}
                onClick={() => props.onTakeOff(a)}
              >
                {takingOff(a.strategy) ? "下线已发出" : "下线"}
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      {a !== null && s !== undefined && (
        <>
          <Rows narrow>
            {s.asked === true && s.approvedManifest !== null && (
              <Row label="审批">新版本待审批</Row>
            )}
            {s.source === true ? (
              <Row label="模式">{KIND.source}</Row>
            ) : (
              m !== null && <Row label="模式">{modeOf(m)}</Row>
            )}
            {m !== null && isSource(m) && (
              <>
                <Row label="读取">{scheduleText(m.run)}</Row>
                <Row label="密钥">{readKeyWord(m)}</Row>
              </>
            )}
            <Row label="提交者">{agentLabel(a.agentName)}</Row>
            {s.enabled && s.env !== undefined && <Row label="环境">{ENV_LABEL[s.env]}</Row>}
            {s.subaccountUid != null && (
              <Row label="子账户">
                <Subaccount uid={s.subaccountUid} names={props.names} />
              </Row>
            )}
            <Row label="版本">
              {s.approvedManifest === null ? "无" : versionLabel(s, s.approvedManifest)}
            </Row>
          </Rows>
          {/* The one place a person sees the id the agent and the engine use. */}
          <p className="font-mono text-xs text-muted-foreground">{s.id}</p>
        </>
      )}
    </SidePanel>
  );
}

function Strategies() {
  const { retired, agents, resumable, names } = Route.useLoaderData();
  const { tab = "running" } = Route.useSearch();
  const navigate = useNavigate();
  const router = useRouter();
  const action = useAction();
  const [open, setOpen] = useState<Open | null>(null);
  const [panel, setPanel] = useState<string | null>(null);
  const tightened = tightenedRows(resumable);

  const lists: Record<Tab, AgentStrategy[]> = {
    running: agents.filter((a) => strategyList(a.strategy) === "running"),
    saved: agents.filter((a) => strategyList(a.strategy) === "saved"),
    retired: [],
  };
  // The retired list has a tab only while it has rows.
  const shown: Tab = tab === "retired" && retired.length === 0 ? "running" : tab;

  const takeOff = (a: AgentStrategy) =>
    action.run(
      `off:${a.strategy.id}`,
      async (step) => {
        const registration = await sendTakeOff(step, a);
        setOpen({
          view: "sent",
          title: `下线 ${a.strategy.name ?? a.strategy.id}`,
          code: shortCode(registration.id),
          rows: [],
        });
        await router.invalidate();
      },
      "connecting",
    );

  const resume = (o: Extract<Open, { view: "resume" }>) =>
    action.run(
      o.key,
      async (step) => {
        const r = await o.build();
        const assertion = await passkeyOver(step, r.id);
        await submitResume({
          data: { resume: r as unknown as { [key: string]: Json }, assertion },
        });
        setOpen({ view: "sent", title: `恢复 ${o.name}`, code: shortCode(r.id), rows: [] });
        await router.invalidate();
      },
      "connecting",
    );

  const close = () => {
    action.dismiss();
    setOpen(null);
  };
  const askTakeOff = (a: AgentStrategy) => {
    setPanel(null);
    setOpen({ view: "off", a });
  };

  return (
    <>
      <PageHead
        title="策略"
        action={
          <Button size="md" onClick={() => setOpen({ view: "template" })}>
            <Plus />
            新建策略
          </Button>
        }
      />
      <Tightened rows={tightened} onOpen={() => setOpen({ view: "tightened", rows: tightened })} />
      <div className="flex flex-col gap-8">
        <Tabs
          value={shown}
          onValueChange={(t) =>
            void navigate({
              to: "/strategies",
              search: t === "running" ? {} : { tab: t as Tab },
              replace: true,
            })
          }
        >
          <TabsList>
            <TabsTrigger value="running">{`运行中 ${lists.running.length}`}</TabsTrigger>
            <TabsTrigger value="saved">{`已保存 ${lists.saved.length}`}</TabsTrigger>
            {retired.length > 0 && (
              <TabsTrigger value="retired">{`旧版 ${retired.length}`}</TabsTrigger>
            )}
          </TabsList>
        </Tabs>
        {shown === "retired" ? (
          <RetiredTable rows={retired} />
        ) : lists[shown].length === 0 ? (
          <Empty>{shown === "running" ? "暂无运行中的策略" : "暂无已保存的策略"}</Empty>
        ) : (
          <StrategyTable
            label={shown === "running" ? "运行中" : "已保存"}
            agents={lists[shown]}
            names={names}
            onOpen={setPanel}
            onTakeOff={askTakeOff}
          />
        )}
      </div>

      <StrategyPanel
        a={agents.find((a) => a.strategy.id === panel) ?? null}
        names={names}
        onClose={() => setPanel(null)}
        onTakeOff={askTakeOff}
      />

      <Dialog
        view={open?.view ?? null}
        onClose={close}
        busy={action.busy}
        wide={open?.view === "template"}
      >
        {open?.view === "template" && <TemplateFormView action={action} onCancel={close} />}
        {open?.view === "off" && (
          <TakeOffView
            a={open.a}
            names={names}
            action={action}
            onCancel={close}
            onTakeOff={takeOff}
          />
        )}
        {open?.view === "tightened" && (
          <TightenedView rows={open.rows} onResume={setOpen} onClose={close} />
        )}
        {open?.view === "resume" && (
          <DialogView
            title={`恢复 ${open.name}`}
            badge={<Badge tone={open.tone}>{open.state}</Badge>}
            error={action.errorOf(open.key)}
            actions={
              <>
                <Button variant="ghost" disabled={action.busy} onClick={close}>
                  取消
                </Button>
                <StatefulButton
                  {...action.button(open.key)}
                  icon={<Fingerprint />}
                  onClick={() => void resume(open)}
                >
                  {open.button}
                </StatefulButton>
              </>
            }
          >
            <Rows narrow>
              <Row label="原因">{open.reason}</Row>
            </Rows>
          </DialogView>
        )}
        {open?.view === "sent" && (
          <DialogView title={open.title} actions={<Button onClick={close}>完成</Button>}>
            <SignerLine line={open.code} state="已发送" rows={open.rows} />
          </DialogView>
        )}
      </Dialog>
    </>
  );
}
