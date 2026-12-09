import { Button } from "@sunshine/ui/components/motion/button";
import { Field } from "@/components/field";
import { Link, createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Entry, Row, Rows, Title } from "@/components/rows";
import { SignerLine } from "@/components/signer-line";
import { agentLabel } from "@/lib/enable-row";
import { errorText } from "@/lib/error-text";
import { MODE, readManifest } from "@/lib/manifest";
import { assertOver } from "@/lib/passkey-assert";
import { buildDisableV2 } from "@/lib/registration-v2";
import { buildEngineResume, buildSignerResume, type Resume } from "@/lib/resume";
import {
  listAgentStrategies,
  listResumable,
  listStrategies,
  submitRegistration,
  submitResume,
  type Json,
} from "@/lib/server/console-fns";
import type { AgentStrategy } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { TEMPLATES, formProblem, type TemplateForm } from "@/lib/template";
import { startFromTemplate } from "@/lib/server/template-fns";
import { stateText } from "@/lib/strategy-state";

export const Route = createFileRoute("/_authed/strategies")({
  loader: async () => {
    const [all, agents, resumable] = await Promise.all([
      listStrategies(),
      listAgentStrategies(),
      listResumable(),
    ]);
    // Rows of the retired version 1 path: they can no longer run and are only listed.
    const retired = all.filter((s) => s.kind === "rule") as unknown as RetiredRow[];
    return { retired, agents, resumable };
  },
  head: () => ({ meta: [{ title: "策略 · Sunshine" }] }),
  component: Strategies,
});

interface RetiredRow {
  id: string;
  subaccount: string;
  config: Record<string, unknown>;
}

function FromTemplate() {
  const navigate = useNavigate();
  const [form, setForm] = useState<TemplateForm>({
    template: "sma_strike",
    id: "",
    subaccount: "",
    subaccountUid: "",
    settingsFile: "strategy.sma_strike.yaml",
    checkTime: "",
    riskFile: "risk.yaml",
    instruments: "BTC-USD-",
    maxSize: "1",
    priceBand: "0.05",
    maxOrdersPerDay: "4",
    maxOpenContracts: "1",
    maxNotional: "1",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (key: keyof TemplateForm) => (value: string) => setForm({ ...form, [key]: value });
  const submit = async () => {
    setError(formProblem(form));
    if (formProblem(form) !== null) return;
    setBusy(true);
    try {
      const { hash } = await startFromTemplate({ data: form });
      await navigate({ to: "/manifest/$hash", params: { hash } });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-4 border-t border-border pt-12"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Title>从模板新建 · {TEMPLATES[form.template].title}</Title>
      <Field label="策略 ID" value={form.id} onChange={set("id")} placeholder="SmaStrike-002" />
      <Field label="子账户" value={form.subaccount} onChange={set("subaccount")} />
      <Field label="子账户 UID" value={form.subaccountUid} onChange={set("subaccountUid")} />
      <Field label="参数文件" value={form.settingsFile} onChange={set("settingsFile")} />
      <Field
        label="检查时间（UTC）"
        value={form.checkTime}
        onChange={set("checkTime")}
        placeholder="参数文件中的时间"
      />
      <Field label="风控文件" value={form.riskFile} onChange={set("riskFile")} />
      <Field label="合约前缀" value={form.instruments} onChange={set("instruments")} />
      <Field label="单笔张数上限" value={form.maxSize} onChange={set("maxSize")} />
      <Field label="价格偏离上限" value={form.priceBand} onChange={set("priceBand")} />
      <Field label="每日订单数" value={form.maxOrdersPerDay} onChange={set("maxOrdersPerDay")} />
      <Field
        label="持仓张数上限"
        value={form.maxOpenContracts}
        onChange={set("maxOpenContracts")}
      />
      <Field label="名义价值上限（BTC）" value={form.maxNotional} onChange={set("maxNotional")} />
      <div className="flex">
        <Button type="submit" disabled={busy || form.id === "" || form.subaccount === ""}>
          提交审核
        </Button>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </form>
  );
}

const TIGHTENED: Record<string, string> = {
  HALTED: "已停止交易",
  REDUCING: "只减仓",
  tighten_only: "只减仓",
};

/**
 * What the engine and the signer have tightened, with the reason they gave. Only a human's
 * passkey moves either back; the page names the state and reason it shows, so a resume signed
 * for an older one is refused.
 */
function Tightened(props: {
  resumable: Awaited<ReturnType<typeof listResumable>>;
  busy: boolean;
  onResume: (build: () => Promise<Resume>) => void;
}) {
  const { engine, signer } = props.resumable;
  const signerTight = signer?.state === "tighten_only" ? signer : null;
  if (engine.length === 0 && signerTight === null && signer?.state !== "halted") return null;
  return (
    <section className="flex flex-col gap-6">
      <Title>交易状态</Title>
      <ul className="flex flex-col gap-12">
        {engine.map((t) => (
          <Entry
            key={t.strategy}
            name={t.strategy === "*" ? "全部策略" : t.strategy}
            state={TIGHTENED[t.state] ?? t.state}
            actions={
              <Button
                variant="secondary"
                disabled={props.busy}
                onClick={() =>
                  props.onResume(() => buildEngineResume(t.strategy, t.state, t.reason))
                }
              >
                用通行密钥恢复交易
              </Button>
            }
          >
            <Rows>
              <Row label="原因">{t.reason}</Row>
            </Rows>
          </Entry>
        ))}
        {signerTight !== null && (
          <Entry
            name="签名机"
            state={TIGHTENED.tighten_only}
            actions={
              <Button
                variant="secondary"
                disabled={props.busy}
                onClick={() => props.onResume(() => buildSignerResume(signerTight.reason))}
              >
                恢复签名机
              </Button>
            }
          >
            <Rows>
              <Row label="原因">{signerTight.reason}</Row>
            </Rows>
          </Entry>
        )}
        {signer?.state === "halted" && (
          <Entry name="签名机" state="已停机">
            <Rows>
              <Row label="原因">{signer.reason}</Row>
              <Row label="处理">回执链不一致，不能在此恢复，见 docs/signer.md</Row>
            </Rows>
          </Entry>
        )}
      </ul>
    </section>
  );
}

function AgentStrategies(props: {
  agents: AgentStrategy[];
  busy: boolean;
  onTakeOff: (a: AgentStrategy) => void;
}) {
  return (
    <section className="flex flex-col gap-6">
      <Title as="h1">策略</Title>
      <ul className="flex flex-col gap-12">
        {props.agents.map((a) => {
          const s = a.strategy;
          const manifest = a.approved === null ? null : readManifest(a.approved.body);
          const latest = s.versions.at(-1)?.hash ?? null;
          return (
            <Entry
              key={s.id}
              name={s.id}
              state={stateText(s.state)}
              actions={
                s.enabled && s.approvedManifest !== null ? (
                  <Button
                    variant="secondary"
                    disabled={props.busy}
                    onClick={() => props.onTakeOff(a)}
                  >
                    用通行密钥下线
                  </Button>
                ) : undefined
              }
            >
              <Rows>
                <Row label="提交者">{agentLabel(a.agentName)}</Row>
                <Row label="子账户">{s.subaccount}</Row>
                {manifest !== null && <Row label="模式">{MODE[manifest.mode]}</Row>}
                <Row label="已批准版本">
                  {s.approvedManifest === null ? (
                    "无"
                  ) : (
                    <Link
                      to="/manifest/$hash"
                      params={{ hash: s.approvedManifest }}
                      className="font-mono underline"
                    >
                      {shortCode(s.approvedManifest)}
                    </Link>
                  )}
                </Row>
                {latest !== null && latest !== s.approvedManifest && (
                  <Row label="最新版本">
                    <Link
                      to="/manifest/$hash"
                      params={{ hash: latest }}
                      className="font-mono underline"
                    >
                      {shortCode(latest)}
                    </Link>
                  </Row>
                )}
                {s.approvedManifest !== null && (
                  <Row label="密钥">
                    <Link to="/keys/$strategy" params={{ strategy: s.id }} className="underline">
                      录入或更换
                    </Link>
                  </Row>
                )}
              </Rows>
            </Entry>
          );
        })}
      </ul>
    </section>
  );
}

function Strategies() {
  const { retired, agents, resumable } = Route.useLoaderData();
  const router = useRouter();
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // The registration the signer holds: its codes are in the signer's message during the hold.
  const [sent, setSent] = useState<{ code: string; manifest: string | null } | null>(null);

  const takeOff = async (a: AgentStrategy) => {
    setBusy(true);
    setStatus(null);
    setSent(null);
    try {
      const manifest = a.approved === null ? null : readManifest(a.approved.body);
      if (manifest === null) throw new Error("无法读取已上线的策略描述");
      const registration = await buildDisableV2(manifest, a.strategy.approvedManifest);
      const assertion = await assertOver(registration.id);
      await submitRegistration({
        data: { registration: registration as unknown as { [key: string]: Json }, assertion },
      });
      setSent({
        code: shortCode(registration.id),
        manifest: shortCode(registration.body.manifest_hash),
      });
      await router.invalidate();
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const resume = async (build: () => Promise<Resume>) => {
    setBusy(true);
    setStatus(null);
    setSent(null);
    try {
      const r = await build();
      const assertion = await assertOver(r.id);
      await submitResume({
        data: { resume: r as unknown as { [key: string]: Json }, assertion },
      });
      setSent({ code: shortCode(r.id), manifest: null });
      await router.invalidate();
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Tightened resumable={resumable} busy={busy} onResume={(b) => void resume(b)} />
      {agents.length === 0 ? (
        <>
          <Title as="h1">策略</Title>
          <p className="text-muted-foreground">暂无策略</p>
        </>
      ) : (
        <AgentStrategies agents={agents} busy={busy} onTakeOff={(a) => void takeOff(a)} />
      )}
      {sent && (
        <SignerLine
          line={sent.code}
          state="已发送"
          rows={sent.manifest === null ? [] : [["策略描述", sent.manifest]]}
        />
      )}
      {status && (
        <p className={status.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
          {status.text}
        </p>
      )}
      <FromTemplate />
      {retired.length > 0 && (
        <section className="flex flex-col gap-6 border-t border-border pt-12">
          <Title>已停用（旧版）</Title>
          <ul className="flex flex-col gap-12">
            {retired.map((s) => (
              <Entry key={s.id} name={s.id} state="已停用（旧版）">
                <Rows>
                  <Row label="子账户">{s.subaccount}</Row>
                  <Row label="参数文件">{String(s.config.settings_file)}</Row>
                </Rows>
              </Entry>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
