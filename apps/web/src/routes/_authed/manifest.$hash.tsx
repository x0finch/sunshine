import { BouncyAccordion } from "@sunshine/ui/components/motion/bouncy-accordion";
import { Button } from "@sunshine/ui/components/motion/button";
import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import { CodeText, DiffView } from "@/components/diff-view";
import { SignerLine } from "@/components/signer-line";
import { Steps } from "@/components/steps";
import type { FileDiff } from "@/lib/code-diff";
import { agentLabel } from "@/lib/enable-row";
import { HOLDER, MODE, limitLines, slotLines } from "@/lib/manifest";
import { assertOver } from "@/lib/passkey-assert";
import { buildEnableV2 } from "@/lib/registration-v2";
import { review, type Review } from "@/lib/review";
import { getReview, submitRegistration, type Json } from "@/lib/server/engine";
import { shortCode } from "@/lib/short-code";

export const Route = createFileRoute("/_authed/manifest/$hash")({
  loader: ({ params }) => getReview({ data: params.hash }),
  component: ManifestReview,
});

function Section(props: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4 border-t border-border pt-12">
      <h2 className="text-base font-medium">{props.title}</h2>
      {props.children}
    </section>
  );
}

const FILE_STATE: Record<FileDiff["state"], string> = {
  added: "New",
  removed: "Removed",
  changed: "Changed",
  same: "Unchanged",
};

function fileTitle(f: FileDiff, first: boolean): ReactNode {
  const counts = f.state === "changed" ? ` +${f.added} −${f.removed}` : "";
  return (
    <span className="flex items-baseline justify-between gap-4">
      <span className="font-mono text-sm break-all">{f.path}</span>
      {!first && (
        <span className="shrink-0 text-xs text-muted-foreground">
          {FILE_STATE[f.state] + counts}
        </span>
      )}
    </span>
  );
}

function Files(props: { files: FileDiff[]; first: boolean }) {
  return (
    <BouncyAccordion
      items={props.files.map((f) => ({
        id: f.path,
        title: fileTitle(f, props.first),
        description:
          f.state === "changed" ? (
            <div className="flex flex-col gap-6">
              <DiffView lines={f.lines} />
              <CodeText text={f.text} />
            </div>
          ) : (
            <CodeText text={f.text} />
          ),
      }))}
    />
  );
}

function ManifestReview() {
  const loaded = Route.useLoaderData();
  const { hash } = Route.useParams();
  const router = useRouter();
  // Kept with the hash it was computed for, so another version's result is never shown.
  const [checked, setChecked] = useState<{ hash: string; r: Review | null } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The registration the signer holds: its code is in the signer's message during the hold.
  const [sent, setSent] = useState<string | null>(null);

  useEffect(() => {
    if (loaded)
      void review(hash, loaded.input)
        .then((r) => setChecked({ hash, r }))
        .catch(() => setChecked({ hash, r: null }));
  }, [loaded, hash]);

  if (!loaded) return <p className="text-muted-foreground">No manifest with this hash.</p>;
  if (checked?.hash !== hash) return <p className="text-muted-foreground">Checking hashes…</p>;
  const r = checked.r;
  if (r === null)
    return (
      <p className="text-sm text-destructive">
        This is not a manifest this page can show in full. Do not approve it.
      </p>
    );

  const m = r.manifest;
  const strategy = loaded.input.strategy;
  const first = strategy.approvedManifest === null;

  const sign = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const registration = await buildEnableV2(m, strategy.itemPublicKey);
      const assertion = await assertOver(registration.id);
      await submitRegistration({
        data: { registration: registration as unknown as { [key: string]: Json }, assertion },
      });
      setSent(shortCode(registration.id));
      await router.invalidate();
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  };

  const codes = `描述文件 ${r.codes.manifest}${r.codes.code === null ? "" : ` · 代码 ${r.codes.code}`}`;

  return (
    <>
      <Steps current={1} />
      {sent === null ? (
        <SignerLine line={r.codes.manifest} detail={codes}>
          {r.blocked.length > 0
            ? "This version cannot be signed; the reasons are at the end of the page."
            : "After you sign, the signer's Telegram message shows these codes. Compare them during its 10-second hold; if one differs, press 撤销 there."}
        </SignerLine>
      ) : (
        <SignerLine line={sent} detail={codes}>
          {`Sent as ${sent}. Compare it and the codes above with the signer's Telegram message; if one differs, press 撤销 there before the hold ends. `}
          <Link
            to="/keys/$strategy"
            params={{ strategy: m.id }}
            className="text-foreground underline"
          >
            Then enter its keys.
          </Link>
        </SignerLine>
      )}
      <div className="flex flex-col gap-4">
        <h1 className="text-[18px] font-semibold">{m.title}</h1>
        {m.description !== "" && <p className="text-sm whitespace-pre-wrap">{m.description}</p>}
        <dl className="grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
          <dt className="text-muted-foreground">Strategy</dt>
          <dd>{m.id}</dd>
          <dt className="text-muted-foreground">Submitted by</dt>
          <dd>
            {agentLabel(loaded.agentName)}
            <span className="block font-mono text-xs text-muted-foreground">
              {loaded.input.manifest.submittedBy}
            </span>
          </dd>
          <dt className="text-muted-foreground">Mode</dt>
          <dd>{MODE[m.mode]}</dd>
          <dt className="text-muted-foreground">Subaccount</dt>
          <dd>{m.subaccount}</dd>
          <dt className="text-muted-foreground">Manifest</dt>
          <dd className="font-mono text-xs break-all">{r.hash}</dd>
        </dl>
      </div>

      <Section title="Keys">
        <ul className="flex flex-col gap-3 text-sm">
          {slotLines(m).map((s) => (
            <li key={s.slot} className="flex flex-col gap-1">
              <span className="font-mono">{s.slot}</span>
              <span className="text-muted-foreground">{`${s.text}.`}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Limits">
        <ul className="flex flex-col gap-3 text-sm">
          {limitLines(m.limits).map((l) => (
            <li key={l.field}>{l.text}</li>
          ))}
        </ul>
        <p className="text-sm text-muted-foreground">
          The signing machine enforces these, or its own rules where they are tighter. An agent
          strategy can only sell to open and buy back to close.
        </p>
      </Section>

      <Section title={`Risk caps: ${m.risk.name}`}>
        {r.risk === null ? (
          <p className="text-sm text-destructive">The risk file could not be shown.</p>
        ) : (
          <>
            <ul className="flex flex-col gap-3 text-sm">
              {r.risk.map((l) => (
                <li key={l.key} className={l.known ? undefined : "font-mono text-xs"}>
                  {l.text}
                </li>
              ))}
            </ul>
            <BouncyAccordion
              items={[
                {
                  id: "file",
                  title: <span className="text-sm">The file as written</span>,
                  description: <CodeText text={loaded.input.risk?.text ?? ""} />,
                },
              ]}
            />
          </>
        )}
        <p className="font-mono text-xs break-all text-muted-foreground">{m.risk.hash}</p>
      </Section>

      <Section title="Network">
        {m.hosts.length === 0 ? (
          <p className="text-sm">Reaches no outside host.</p>
        ) : (
          <ul className="flex flex-col gap-1 font-mono text-sm">
            {m.hosts.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Changes since the approved version">
        {first ? (
          <p className="text-sm">First version: nothing was approved for this strategy before.</p>
        ) : r.isApproved ? (
          <p className="text-sm">This is the approved version.</p>
        ) : r.changes === null ? (
          <p className="text-sm text-destructive">The difference could not be shown.</p>
        ) : r.changes.length === 0 ? (
          <p className="text-sm">No field differs.</p>
        ) : (
          <ul className="flex flex-col gap-4 text-sm">
            {r.changes.map((c) => (
              <li key={c.label} className="flex flex-col gap-1">
                <span className="text-muted-foreground">
                  {c.note ? `${c.label} · ${c.note}` : c.label}
                </span>
                <span className="break-words text-muted-foreground line-through">{c.before}</span>
                <span className="font-medium break-words">{c.after}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {m.code !== undefined && (
        <Section title="Code">
          <dl className="grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
            <dt className="text-muted-foreground">Starts at</dt>
            <dd className="font-mono">{m.code.entry}</dd>
            <dt className="text-muted-foreground">Bundle</dt>
            <dd className="font-mono text-xs break-all">{m.code.hash}</dd>
          </dl>
          {r.files === null ? (
            <p className="text-sm text-destructive">The code could not be shown.</p>
          ) : (
            <Files files={r.files} first={strategy.approvedManifest === null || r.isApproved} />
          )}
        </Section>
      )}

      {m.settings_hash !== undefined && (
        <Section title="Settings">
          {r.settings === null ? (
            <p className="text-sm text-destructive">The settings could not be shown.</p>
          ) : (
            <>
              <CodeText text={r.settings.text} />
              {r.settings.diff !== null &&
                (r.settings.diff.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Same as the approved version.</p>
                ) : (
                  <DiffView lines={r.settings.diff} />
                ))}
            </>
          )}
          <p className="font-mono text-xs break-all text-muted-foreground">{m.settings_hash}</p>
        </Section>
      )}

      <section className="flex flex-col gap-4 border-t border-border pt-12">
        {r.blocked.length > 0 ? (
          <ul className="flex flex-col gap-2 text-sm text-destructive">
            {r.blocked.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {`Every hash above was recomputed in this browser. Your passkey signs this manifest; the ${HOLDER.trade.toLowerCase()} and the supervisor check it again. The strategy starts once its keys are entered.`}
            </p>
            <Button onClick={() => void sign()} disabled={busy || sent !== null}>
              Approve and put live with passkey
            </Button>
          </>
        )}
        {status && <p className="text-sm text-destructive">{status}</p>}
      </section>
    </>
  );
}
