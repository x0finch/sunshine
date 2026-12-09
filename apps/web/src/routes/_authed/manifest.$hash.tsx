import { BouncyAccordion } from "@sunshine/ui/components/motion/bouncy-accordion";
import { Button, buttonVariants } from "@sunshine/ui/components/motion/button";
import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import { CodeText, DiffView } from "@/components/diff-view";
import { Row, Rows } from "@/components/rows";
import { SignerLine } from "@/components/signer-line";
import type { FileDiff } from "@/lib/code-diff";
import { agentLabel } from "@/lib/enable-row";
import { MODE, limitLines, slotLines, type Change } from "@/lib/manifest";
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
      <span className="truncate font-mono">{f.path}</span>
      {!first && (
        <span className="shrink-0 font-normal text-muted-foreground">
          {FILE_STATE[f.state] + counts}
        </span>
      )}
    </span>
  );
}

// beUI's accordion at the sizes DESIGN.md allows: 14px text, a 56px row, an 18px chevron.
const ACCORDION = {
  trigger: "min-h-14",
  title: "text-sm",
  description: "text-sm",
  chevron: "[&_svg]:size-[18px]",
};

function Files(props: { files: FileDiff[]; first: boolean }) {
  return (
    <BouncyAccordion
      classNames={ACCORDION}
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

/** One changed field: the old value struck through, then the new one. */
function ChangeRow(props: { change: Change }) {
  const c = props.change;
  return (
    <Row label={c.label}>
      <span className="text-muted-foreground line-through">{c.before}</span>
      <span aria-hidden className="text-muted-foreground">
        {" → "}
      </span>
      {/* The one functional mark: a limit that lets the strategy do more. */}
      <span className={c.note === "looser" ? "font-medium text-warn" : "font-medium"}>
        {c.after}
      </span>
      {c.note !== undefined && <span className="sr-only">{` (${c.note})`}</span>}
    </Row>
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
      <p className="text-sm text-destructive">This is not a manifest this page can show in full.</p>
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

  const codes: [string, string][] = [["描述文件", r.codes.manifest]];
  if (r.codes.code !== null) codes.push(["代码", r.codes.code]);
  const risk = loaded.input.risk;

  return (
    <>
      {sent === null ? (
        <SignerLine
          line={r.codes.manifest}
          state={r.blocked.length > 0 ? "Blocked" : undefined}
          blocked={r.blocked.length > 0}
          rows={codes}
        />
      ) : (
        <>
          <SignerLine line={sent} state="Sent" rows={codes} />
          <Link
            to="/keys/$strategy"
            params={{ strategy: m.id }}
            className={buttonVariants({ variant: "secondary", className: "self-start" })}
          >
            Enter keys
          </Link>
        </>
      )}
      <div className="flex flex-col gap-4">
        <h1 className="text-lg font-semibold">{m.title}</h1>
        {m.description !== "" && <p className="text-sm whitespace-pre-wrap">{m.description}</p>}
        <Rows>
          <Row label="Strategy">{m.id}</Row>
          <Row label="Agent">{agentLabel(loaded.agentName)}</Row>
          <Row label="Agent id" mono>
            {loaded.input.manifest.submittedBy}
          </Row>
          <Row label="Mode">{MODE[m.mode]}</Row>
          <Row label="Subaccount">{m.subaccount}</Row>
          <Row label="Manifest" mono>
            {r.hash}
          </Row>
        </Rows>
      </div>

      <Section title="Keys">
        <Rows>
          {slotLines(m).map((s) => (
            <Row key={s.slot} label={<span className="font-mono">{s.slot}</span>}>
              {`${s.venue} · ${s.access} · ${s.holder}`}
            </Row>
          ))}
        </Rows>
      </Section>

      <Section title="Limits">
        <Rows>
          {limitLines(m.limits).map((l) => (
            <Row key={l.field} label={l.label} mono={l.field === "instruments"}>
              {l.value}
            </Row>
          ))}
        </Rows>
      </Section>

      <Section title="Risk caps">
        <Rows>
          <Row label="File" mono>
            {m.risk.name}
          </Row>
          <Row label="Hash" mono>
            {m.risk.hash}
          </Row>
          {r.risk?.map((l) => (
            <Row
              key={l.key}
              label={l.known ? l.label : <span className="font-mono">{l.label}</span>}
            >
              {l.value}
            </Row>
          ))}
        </Rows>
        {r.risk === null ? (
          <p className="text-sm text-destructive">The risk file could not be shown.</p>
        ) : (
          <BouncyAccordion
            classNames={ACCORDION}
            items={[
              {
                id: "file",
                title: <span className="font-mono">{m.risk.name}</span>,
                description: <CodeText text={risk?.text ?? ""} />,
              },
            ]}
          />
        )}
      </Section>

      <Section title="Network">
        {m.hosts.length === 0 ? (
          <p className="text-sm text-muted-foreground">None</p>
        ) : (
          <ul className="flex flex-col gap-3 font-mono text-sm">
            {m.hosts.map((h) => (
              <li key={h} className="break-all">
                {h}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Changes">
        {first ? (
          <p className="text-sm text-muted-foreground">First version</p>
        ) : r.isApproved ? (
          <p className="text-sm text-muted-foreground">Approved version</p>
        ) : r.changes === null ? (
          <p className="text-sm text-destructive">The difference could not be shown.</p>
        ) : r.changes.length === 0 ? (
          <p className="text-sm text-muted-foreground">None</p>
        ) : (
          <Rows>
            {r.changes.map((c) => (
              <ChangeRow key={c.label} change={c} />
            ))}
          </Rows>
        )}
      </Section>

      {m.code !== undefined && (
        <Section title="Code">
          <Rows>
            <Row label="Entry" mono>
              {m.code.entry}
            </Row>
            <Row label="Bundle" mono>
              {m.code.hash}
            </Row>
          </Rows>
          {r.files === null ? (
            <p className="text-sm text-destructive">The code could not be shown.</p>
          ) : (
            <Files files={r.files} first={strategy.approvedManifest === null || r.isApproved} />
          )}
        </Section>
      )}

      {m.settings_hash !== undefined && (
        <Section title="Settings">
          <Rows>
            <Row label="Hash" mono>
              {m.settings_hash}
            </Row>
          </Rows>
          {r.settings === null ? (
            <p className="text-sm text-destructive">The settings could not be shown.</p>
          ) : (
            <>
              <CodeText text={r.settings.text} />
              {r.settings.diff !== null && r.settings.diff.length > 0 && (
                <DiffView lines={r.settings.diff} />
              )}
            </>
          )}
        </Section>
      )}

      <section className="flex flex-col gap-4 border-t border-border pt-12">
        {r.blocked.length > 0 ? (
          <ul className="flex flex-col gap-3 text-sm text-destructive">
            {r.blocked.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : (
          <Button onClick={() => void sign()} disabled={busy || sent !== null}>
            Approve and put live with passkey
          </Button>
        )}
        {status && <p className="text-sm text-destructive">{status}</p>}
      </section>
    </>
  );
}
