import { Button } from "@sunshine/ui/components/motion/button";
import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { EMPTY, KeyFields, complete } from "@/components/key-fields";
import { SignerLine } from "@/components/signer-line";
import { Steps } from "@/components/steps";
import { itemHash } from "@/lib/item-hash";
import { buildRequestV2, keyFingerprint, type ApiKey } from "@/lib/key-intake";
import { readManifest, type Manifest } from "@/lib/manifest";
import { assertOver } from "@/lib/passkey-assert";
import { getAgentStrategy, intakeKeys, submitKeys, type Json } from "@/lib/server/engine";
import { shortCode } from "@/lib/short-code";
import { slotStatus } from "@/lib/slots";

export const Route = createFileRoute("/_authed/keys_/$strategy")({
  loader: async ({ params }) => {
    const [recipients, found] = await Promise.all([
      intakeKeys(),
      getAgentStrategy({ data: params.strategy }),
    ]);
    return { recipients, found };
  },
  component: SlotKeys,
});

const HINT = {
  trade: "Read and Trade only, no Withdraw, bound to the signer's IP.",
  read: "Read only, bound to the engine's IP.",
};

function SlotKeys() {
  const { recipients, found } = Route.useLoaderData();
  const { strategy: id } = Route.useParams();
  const router = useRouter();
  // The approved manifest, once this browser has hashed it to the hash the engine names.
  const [checked, setChecked] = useState<{ id: string; manifest: Manifest | null } | null>(null);
  const [keys, setKeys] = useState<Record<string, ApiKey>>({});
  const [prints, setPrints] = useState<{ signer: string; supervisor: string } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // The request the signer holds: its code is in the signer's message during the hold.
  const [sent, setSent] = useState<{ code: string; trade: string[] } | null>(null);
  const [busy, setBusy] = useState(false);

  const approvedHash = found?.strategy.approvedManifest ?? null;
  useEffect(() => {
    const manifest = found?.approved ? readManifest(found.approved.body) : null;
    void (manifest === null ? Promise.resolve(null) : itemHash(manifest)).then((h) =>
      setChecked({
        id,
        manifest: manifest !== null && h === approvedHash && manifest.id === id ? manifest : null,
      }),
    );
  }, [found, approvedHash, id]);

  useEffect(() => {
    void Promise.all([
      keyFingerprint(recipients.signer),
      keyFingerprint(recipients.supervisor),
    ]).then(([signer, supervisor]) => setPrints({ signer, supervisor }));
  }, [recipients]);

  if (!found) return <p className="text-muted-foreground">No agent strategy with this name.</p>;
  if (approvedHash === null)
    return (
      <>
        <Steps current={1} />
        <h1 className="text-[18px] font-semibold">{`Keys for ${id}`}</h1>
        <p className="text-sm">
          No manifest of this strategy is approved yet. Keys are entered for the slots of an
          approved manifest.
        </p>
        <Link to="/" className="text-sm underline">
          Go to approvals
        </Link>
      </>
    );
  if (checked?.id !== id) return <p className="text-muted-foreground">Checking the manifest…</p>;
  const manifest = checked.manifest;
  if (manifest === null)
    return (
      <p className="text-sm text-destructive">
        The approved manifest shown does not have the hash the engine names. Enter no key.
      </p>
    );

  const slots = slotStatus(manifest, found.strategy.readKeys);
  const entered = Object.entries(keys).filter(([, k]) => Object.values(k).some(Boolean));
  const ready = entered.length > 0 && entered.every(([, k]) => complete(k));

  const send = async () => {
    setBusy(true);
    setStatus(null);
    setSent(null);
    try {
      const request = await buildRequestV2(
        manifest,
        approvedHash,
        Object.fromEntries(entered),
        recipients,
      );
      const assertion = await assertOver(request.id);
      await submitKeys({
        data: { request: request as unknown as { [key: string]: Json }, assertion },
      });
      setKeys({});
      setSent({
        code: shortCode(request.id),
        trade: slots
          .filter((s) => s.permission === "trade" && s.slot in request.envelopes)
          .map((s) => s.slot),
      });
      await router.invalidate();
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Steps current={2} />
      <div className="flex flex-col gap-4">
        <h1 className="text-[18px] font-semibold">{`Keys for ${id}`}</h1>
        <p className="text-sm text-muted-foreground">
          Keys are encrypted in this browser before they leave it: a trade key to the signer, a
          read-only key to the supervisor. Neither is ever shown again. The strategy starts when
          every read slot holds a key; the signer refuses its orders until the trade slot does.
        </p>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
          <dt className="text-muted-foreground">Subaccount</dt>
          <dd>{manifest.subaccount}</dd>
          <dt className="text-muted-foreground">Manifest</dt>
          <dd>
            <Link
              to="/manifest/$hash"
              params={{ hash: approvedHash }}
              className="font-mono underline"
            >
              {shortCode(approvedHash)}
            </Link>
          </dd>
        </dl>
      </div>
      <form
        className="flex flex-col gap-12"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {slots.map((s) => (
          <div key={s.slot} className="flex flex-col gap-4 border-t border-border pt-12">
            <div className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-4">
                <h2 className="font-mono text-base font-medium">{s.slot}</h2>
                <span className="text-sm text-muted-foreground">
                  {`${s.permission === "trade" ? "Trade" : "Read-only"} · ${s.holder}`}
                </span>
              </div>
              <p
                className={
                  s.held === false ? "text-sm font-medium" : "text-sm text-muted-foreground"
                }
              >
                {s.text}
              </p>
            </div>
            <KeyFields
              title={s.slot}
              hint={HINT[s.permission]}
              legend={false}
              value={keys[s.slot] ?? EMPTY}
              onChange={(v) => setKeys({ ...keys, [s.slot]: v })}
            />
          </div>
        ))}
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
        <SignerLine
          line={sent.code}
          detail={sent.trade.length === 0 ? undefined : `密钥槽 ${sent.trade.join(", ")}`}
        >
          {sent.trade.length > 0
            ? `Sent as ${sent.code}. Compare it with the signer's Telegram message; if it differs, press 撤销 there before the hold ends.`
            : `Sent as ${sent.code}. The supervisor checks it and stores it; reload to see the slot filled.`}
        </SignerLine>
      )}
      {status && <p className="text-sm text-destructive">{status}</p>}
    </>
  );
}
