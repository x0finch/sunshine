import { Button } from "@sunshine/ui/components/motion/button";
import { Field } from "@/components/field";
import { startAuthentication } from "@simplewebauthn/browser";
import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { EMPTY, KeyFields, complete } from "@/components/key-fields";
import { Row, Rows, Title } from "@/components/rows";
import { errorText } from "@/lib/error-text";
import { SignerLine } from "@/components/signer-line";
import { hexToBase64Url } from "@/lib/item-hash";
import { buildRequest, keyFingerprint, type ApiKey, type Role } from "@/lib/key-intake";
import { intakeKeys, listAgentStrategies, submitKeys, type Json } from "@/lib/server/engine";
import { shortCode } from "@/lib/short-code";

export const Route = createFileRoute("/_authed/keys")({
  loader: async () => {
    const [recipients, agents] = await Promise.all([intakeKeys(), listAgentStrategies()]);
    return { recipients, agents: agents.map((a) => a.strategy) };
  },
  head: () => ({ meta: [{ title: "密钥 · Sunshine" }] }),
  component: Keys,
});

function Keys() {
  const { recipients, agents } = Route.useLoaderData();
  const [strategy, setStrategy] = useState("");
  const [subaccount, setSubaccount] = useState("");
  const [trade, setTrade] = useState(EMPTY);
  const [read, setRead] = useState(EMPTY);
  const [prints, setPrints] = useState<{ signer: string; supervisor: string } | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  // The request the signer holds: its code is in the signer's message during the hold.
  const [sent, setSent] = useState<{ code: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void Promise.all([
      keyFingerprint(recipients.signer),
      keyFingerprint(recipients.supervisor),
    ]).then(([signer, supervisor]) => setPrints({ signer, supervisor }));
  }, [recipients]);

  const partial = [trade, read].some(
    (k) => !complete(k) && k !== EMPTY && Object.values(k).some(Boolean),
  );
  const ready =
    strategy !== "" && subaccount !== "" && !partial && (complete(trade) || complete(read));

  const send = async () => {
    setBusy(true);
    setStatus(null);
    setSent(null);
    try {
      const keys: Partial<Record<Role, ApiKey>> = {};
      if (complete(trade)) keys.trade = trade;
      if (complete(read)) keys.read = read;
      const request = await buildRequest(strategy, subaccount, keys, recipients);
      const r = await startAuthentication({
        optionsJSON: {
          challenge: hexToBase64Url(request.id),
          rpId: location.hostname,
          userVerification: "required",
          timeout: 60_000,
        },
      });
      await submitKeys({
        data: {
          request: request as unknown as { [key: string]: Json },
          assertion: {
            credentialId: r.id,
            authenticatorData: r.response.authenticatorData,
            clientDataJson: r.response.clientDataJSON,
            signature: r.response.signature,
          },
        },
      });
      setTrade(EMPTY);
      setRead(EMPTY);
      setSent({ code: shortCode(request.id) });
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Title as="h1">交易所密钥</Title>
      {agents.length > 0 && (
        <section className="flex flex-col gap-4">
          <Title>Agent 策略</Title>
          <ul className="flex flex-col gap-3 text-sm">
            {agents.map((s) => (
              <li key={s.id} className="flex items-baseline justify-between gap-6">
                {s.approvedManifest === null ? (
                  <span>{s.id}</span>
                ) : (
                  <Link to="/keys/$strategy" params={{ strategy: s.id }} className="underline">
                    {s.id}
                  </Link>
                )}
                <span className="text-muted-foreground">
                  {s.approvedManifest === null ? "未批准" : "已批准"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <form
        className="flex flex-col gap-12"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <div className="flex flex-col gap-4">
          {agents.length > 0 && <Title>内置策略</Title>}
          <Field label="策略" value={strategy} onChange={setStrategy} placeholder="SmaStrike-001" />
          <Field label="子账户" value={subaccount} onChange={setSubaccount} />
        </div>
        <KeyFields title="交易密钥" value={trade} onChange={setTrade} />
        <KeyFields title="只读密钥" value={read} onChange={setRead} />
        <Button type="submit" disabled={!ready || busy}>
          加密并用通行密钥批准
        </Button>
      </form>
      {prints && (
        <Rows>
          <Row label="签名机公钥指纹" mono>
            {prints.signer}
          </Row>
          <Row label="进程管理器公钥指纹" mono>
            {prints.supervisor}
          </Row>
        </Rows>
      )}
      {sent && <SignerLine line={sent.code} state="已发送" />}
      {status && (
        <p className={status.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
          {status.text}
        </p>
      )}
    </>
  );
}
