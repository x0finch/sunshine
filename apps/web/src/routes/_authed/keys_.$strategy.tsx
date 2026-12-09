import { Button, buttonVariants } from "@sunshine/ui/components/motion/button";
import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { EMPTY, KeyFields, complete } from "@/components/key-fields";
import { Heading, Row, Rows } from "@/components/rows";
import { SignerLine } from "@/components/signer-line";
import { itemHash } from "@/lib/item-hash";
import { buildRequestV2, keyFingerprint, type ApiKey } from "@/lib/key-intake";
import { ACCESS, readManifest, type Manifest } from "@/lib/manifest";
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
        <Heading1 state="Not approved">{`Keys for ${id}`}</Heading1>
        <Link to="/" className={buttonVariants({ variant: "secondary", className: "self-start" })}>
          Approvals
        </Link>
      </>
    );
  if (checked?.id !== id) return <p className="text-muted-foreground">Checking the manifest…</p>;
  const manifest = checked.manifest;
  if (manifest === null)
    return (
      <p className="text-sm text-destructive">
        The approved manifest shown does not have the hash the engine names.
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
      <div className="flex flex-col gap-4">
        <Heading1>{`Keys for ${id}`}</Heading1>
        <Rows>
          <Row label="Subaccount">{manifest.subaccount}</Row>
          <Row label="Manifest">
            <Link
              to="/manifest/$hash"
              params={{ hash: approvedHash }}
              className="font-mono underline"
            >
              {shortCode(approvedHash)}
            </Link>
          </Row>
        </Rows>
      </div>
      <form
        className="flex flex-col gap-12"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {slots.map((s) => (
          <div key={s.slot} className="flex flex-col gap-4">
            <Heading mono state={s.state}>
              {s.slot}
            </Heading>
            <Rows>
              <Row label="Access">{ACCESS[s.permission]}</Row>
              <Row label="Holder">{s.holder}</Row>
              {s.print !== null && (
                <Row label="Stored key" mono>
                  {s.print}
                </Row>
              )}
            </Rows>
            <KeyFields
              title={s.slot}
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
        <Rows>
          <Row label="Signer key" mono>
            {prints.signer}
          </Row>
          <Row label="Supervisor key" mono>
            {prints.supervisor}
          </Row>
        </Rows>
      )}
      {sent && (
        <SignerLine
          line={sent.code}
          state="Sent"
          rows={sent.trade.length === 0 ? undefined : [["密钥槽", sent.trade.join(", ")]]}
        />
      )}
      {status && <p className="text-sm text-destructive">{status}</p>}
    </>
  );
}

function Heading1(props: { children: string; state?: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
      <h1 className="text-lg font-semibold">{props.children}</h1>
      {props.state !== undefined && (
        <span className="text-sm text-muted-foreground">{props.state}</span>
      )}
    </div>
  );
}
