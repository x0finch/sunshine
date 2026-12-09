import { Button } from "@sunshine/ui/components/motion/button";
import { Input } from "@sunshine/ui/components/motion/input";
import { startAuthentication } from "@simplewebauthn/browser";
import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { EMPTY, KeyFields, complete } from "@/components/key-fields";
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
  const [sent, setSent] = useState<{ code: string; trade: boolean } | null>(null);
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
      setSent({ code: shortCode(request.id), trade: keys.trade !== undefined });
    } catch (e) {
      setStatus({ ok: false, text: e instanceof Error ? e.message : "Failed" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1 className="text-[18px] font-semibold">Exchange keys</h1>
      <p className="text-sm text-muted-foreground">
        Keys are encrypted in this browser before they leave it: the trade key to the signer, the
        read-only key to the supervisor. Neither is ever shown again.
      </p>
      {agents.length > 0 && (
        <section className="flex flex-col gap-4">
          <h2 className="text-base font-medium">Strategies from agents</h2>
          <ul className="flex flex-col gap-3 text-sm">
            {agents.map((s) => (
              <li key={s.id} className="flex items-baseline justify-between gap-4">
                {s.approvedManifest === null ? (
                  <span>{s.id}</span>
                ) : (
                  <Link to="/keys/$strategy" params={{ strategy: s.id }} className="underline">
                    {s.id}
                  </Link>
                )}
                <span className="text-muted-foreground">
                  {s.approvedManifest === null
                    ? "Approve its manifest first"
                    : "Keys by the slots of its manifest"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <form
        className="flex flex-col gap-8"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <div className="flex flex-col gap-4">
          {agents.length > 0 && <h2 className="text-base font-medium">Built-in strategy</h2>}
          <Input
            label="Strategy"
            value={strategy}
            onChange={setStrategy}
            placeholder="SmaStrike-001"
          />
          <Input label="Subaccount" value={subaccount} onChange={setSubaccount} />
        </div>
        <KeyFields
          title="Trade"
          hint="Read and Trade only, no Withdraw, bound to the signer's IP."
          value={trade}
          onChange={setTrade}
        />
        <KeyFields
          title="Read-only"
          hint="Read only, bound to the engine's IP."
          value={read}
          onChange={setRead}
        />
        <Button type="submit" disabled={!ready || busy}>
          Encrypt and approve with passkey
        </Button>
      </form>
      {prints && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-8 gap-y-2 text-sm">
          <dt className="text-muted-foreground">Signer key</dt>
          <dd className="font-mono text-xs">{prints.signer}</dd>
          <dt className="text-muted-foreground">Supervisor key</dt>
          <dd className="font-mono text-xs">{prints.supervisor}</dd>
        </dl>
      )}
      {sent && (
        <SignerLine line={sent.code}>
          {sent.trade
            ? `Sent as ${sent.code}. Compare it with the signer's Telegram message; if it differs, press 撤销 there before the hold ends.`
            : `Sent as ${sent.code}. The supervisor checks it and reports.`}
        </SignerLine>
      )}
      {status && (
        <p className={status.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
          {status.text}
        </p>
      )}
    </>
  );
}
