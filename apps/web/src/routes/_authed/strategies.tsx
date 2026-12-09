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
import { buildRegistration, type StrategyRow } from "@/lib/registration";
import { buildDisableV2 } from "@/lib/registration-v2";
import {
  listAgentStrategies,
  listStrategies,
  submitRegistration,
  type Json,
} from "@/lib/server/engine";
import type { AgentStrategy } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { TEMPLATES, formProblem, type TemplateForm } from "@/lib/template";
import { startFromTemplate } from "@/lib/server/template-fns";
import { agentState, slotStatus } from "@/lib/slots";

export const Route = createFileRoute("/_authed/strategies")({
  loader: async () => {
    const [all, agents] = await Promise.all([listStrategies(), listAgentStrategies()]);
    // An agent strategy is described by its manifest, not by a class and a configuration.
    const rows = all.filter((s) => s.kind !== "agent") as unknown as StrategyRow[];
    return { rows, agents };
  },
  head: () => ({ meta: [{ title: "策略 · Sunshine" }] }),
  component: Strategies,
});

function stateOf(s: StrategyRow): string {
  if (s.itemPublicKey === null) return "正在生成订单签名密钥";
  if (s.running) return "已上线";
  if (s.enabled) return "批准后有改动";
  return "未上线";
}

function FromTemplate() {
  const navigate = useNavigate();
  const [form, setForm] = useState<TemplateForm>({
    template: "sma_strike",
    id: "",
    subaccount: "",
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

function AgentStrategies(props: {
  agents: AgentStrategy[];
  busy: boolean;
  onTakeOff: (a: AgentStrategy) => void;
}) {
  return (
    <section className="flex flex-col gap-6 border-t border-border pt-12">
      <Title>Agent 策略</Title>
      <ul className="flex flex-col gap-12">
        {props.agents.map((a) => {
          const s = a.strategy;
          const manifest = a.approved === null ? null : readManifest(a.approved.body);
          const slots = manifest === null ? null : slotStatus(manifest, s.readKeys);
          const latest = s.versions.at(-1)?.hash ?? null;
          return (
            <Entry
              key={s.id}
              name={s.id}
              state={agentState(s, slots)}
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
                <Row label="Agent">{agentLabel(a.agentName)}</Row>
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
  const { rows, agents } = Route.useLoaderData();
  const router = useRouter();
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // The registration the signer holds: its codes are in the signer's message during the hold.
  const [sent, setSent] = useState<{
    code: string;
    config: string | null;
    manifest?: string;
  } | null>(null);

  const decide = async (s: StrategyRow, action: "enable" | "disable") => {
    setBusy(true);
    setStatus(null);
    setSent(null);
    try {
      const registration = await buildRegistration(s, action);
      const assertion = await assertOver(registration.id);
      await submitRegistration({
        data: {
          registration: registration as unknown as { [key: string]: Json },
          assertion,
        },
      });
      setSent({
        code: shortCode(registration.id),
        config: action === "enable" ? shortCode(registration.body.config_hash) : null,
      });
      await router.invalidate();
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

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
        config: null,
        manifest: shortCode(registration.body.manifest_hash),
      });
      await router.invalidate();
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Title as="h1">内置策略</Title>
      {rows.length === 0 ? (
        <p className="text-muted-foreground">暂无内置策略</p>
      ) : (
        <ul className="flex flex-col gap-12">
          {rows.map((s) => (
            <Entry
              key={s.id}
              name={s.id}
              state={stateOf(s)}
              actions={
                <Button
                  variant="secondary"
                  disabled={busy || !s.enabled || s.itemPublicKey === null}
                  onClick={() => void decide(s, "disable")}
                >
                  用通行密钥下线
                </Button>
              }
            >
              <Rows>
                <Row label="子账户">{s.subaccount}</Row>
                <Row label="参数文件">{String(s.config.settings_file)}</Row>
                <Row label="风控文件">{String(s.config.risk_file)}</Row>
                <Row label="订单签名公钥" mono>
                  {s.itemPublicKey ?? "—"}
                </Row>
                <Row label="配置哈希" mono>
                  {s.configHash}
                </Row>
              </Rows>
              <div className="flex">
                <Button
                  disabled={busy || s.running || s.itemPublicKey === null}
                  onClick={() => void decide(s, "enable")}
                >
                  用通行密钥上线
                </Button>
              </div>
            </Entry>
          ))}
        </ul>
      )}
      {agents.length > 0 && (
        <AgentStrategies agents={agents} busy={busy} onTakeOff={(a) => void takeOff(a)} />
      )}
      {sent && (
        <SignerLine
          line={sent.code}
          state="已发送"
          rows={
            sent.manifest !== undefined
              ? [["策略描述", sent.manifest]]
              : sent.config === null
                ? undefined
                : [["配置", sent.config]]
          }
        />
      )}
      {status && (
        <p className={status.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
          {status.text}
        </p>
      )}
      <FromTemplate />
    </>
  );
}
