import { Button } from "@sunshine/ui/components/motion/button";
import { Input } from "@sunshine/ui/components/motion/input";
import { startAuthentication } from "@simplewebauthn/browser";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { hexToBase64Url } from "@/lib/item-hash";
import { buildRequest, keyFingerprint, type ApiKey, type Role } from "@/lib/key-intake";
import { intakeKeys, submitKeys, type Json } from "@/lib/server/engine";

export const Route = createFileRoute("/_authed/keys")({
  loader: () => intakeKeys(),
  component: Keys,
});

const EMPTY: ApiKey = { apiKey: "", secret: "", passphrase: "" };

function KeyFields(props: {
  title: string;
  hint: string;
  value: ApiKey;
  onChange: (v: ApiKey) => void;
}) {
  const { title, hint, value, onChange } = props;
  return (
    <fieldset className="flex flex-col gap-4">
      <legend className="mb-1 text-sm font-medium">{title}</legend>
      <p className="text-sm text-muted-foreground">{hint}</p>
      <Input
        label={`${title} API key`}
        value={value.apiKey}
        onChange={(apiKey) => onChange({ ...value, apiKey })}
        autoComplete="off"
      />
      <Input
        label={`${title} secret`}
        type="password"
        value={value.secret}
        onChange={(secret) => onChange({ ...value, secret })}
        autoComplete="off"
      />
      <Input
        label={`${title} passphrase`}
        type="password"
        value={value.passphrase}
        onChange={(passphrase) => onChange({ ...value, passphrase })}
        autoComplete="off"
      />
    </fieldset>
  );
}

function complete(k: ApiKey): boolean {
  return k.apiKey !== "" && k.secret !== "" && k.passphrase !== "";
}

function Keys() {
  const recipients = Route.useLoaderData();
  const [strategy, setStrategy] = useState("");
  const [subaccount, setSubaccount] = useState("");
  const [trade, setTrade] = useState(EMPTY);
  const [read, setRead] = useState(EMPTY);
  const [prints, setPrints] = useState<{ signer: string; supervisor: string } | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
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
      setStatus({
        ok: true,
        text: `Sent as ${request.id.slice(0, 12)}. The signer and the supervisor each check it and report.`,
      });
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
      <form
        className="flex flex-col gap-8"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <div className="flex flex-col gap-4">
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
      {status && (
        <p className={status.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
          {status.text}
        </p>
      )}
    </>
  );
}
