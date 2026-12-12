import { Button, buttonVariants } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { Fragment, useEffect, useState } from "react";
import { Badge, STATE_TONE } from "@/components/badge";
import { Code, Diff } from "@/components/code";
import { Dialog } from "@/components/dialog";
import { BindView, sendBinding } from "@/components/bind-keys";
import { EnableView } from "@/components/enable-view";
import { ActionBar, DetailHead, Section } from "@/components/page";
import { Reject, RejectedRows } from "@/components/reject";
import { Row, Rows } from "@/components/rows";
import { SignerLine } from "@/components/signer-line";
import type { FileDiff } from "@/lib/code-diff";
import { agentLabel } from "@/lib/enable-row";
import { MODE, limitLines, slotLines, type Change } from "@/lib/manifest";
import { buildEnableV2 } from "@/lib/registration-v2";
import { review, type Review } from "@/lib/review";
import type { Env } from "@/lib/env";
import type { EnableSlot, LibraryKey } from "@/lib/library";
import {
  getLibrary,
  getReview,
  rejectManifest,
  submitRegistration,
  type Json,
} from "@/lib/server/console-fns";
import { shortCode } from "@/lib/short-code";
import { LABEL, stateText } from "@/lib/strategy-state";
import { passkeyOver, useAction } from "@/lib/use-action";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/manifest/$hash")({
  loader: async ({ params }) => {
    const [review, library] = await Promise.all([
      getReview({ data: params.hash }),
      // Without the library the version is still shown; only the enable waits for it.
      getLibrary().catch(() => null),
    ]);
    return review === null ? null : { ...review, library: library?.keys ?? null };
  },
  head,
  component: ManifestReview,
});

const BACK = { to: "/approvals", label: "审批", here: "策略描述" } as const;

const FILE_STATE: Record<FileDiff["state"], string> = {
  added: "新增",
  removed: "已删除",
  changed: "已修改",
  same: "未改动",
};

/**
 * Every file of the bundle in full, and before a changed one what changed in it. `first` is a
 * version with nothing to compare against, so no file carries a state word.
 */
function Files(props: { files: FileDiff[]; first: boolean }) {
  return (
    <div className="flex flex-col gap-4">
      {props.files.map((f) => (
        <Fragment key={f.path}>
          {f.state === "changed" && <Diff name={f.path} path={f.path} lines={f.lines} />}
          <Code
            name={props.first ? f.path : `${f.path} · ${FILE_STATE[f.state]}`}
            path={f.path}
            text={f.text}
          />
        </Fragment>
      ))}
    </div>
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
      {c.note !== undefined && (
        <span className="sr-only">{c.note === "looser" ? "（放宽）" : "（收紧）"}</span>
      )}
    </Row>
  );
}

function ManifestReview() {
  const loaded = Route.useLoaderData();
  const { hash } = Route.useParams();
  const router = useRouter();
  // Kept with the hash it was computed for, so another version's result is never shown.
  const [checked, setChecked] = useState<{ hash: string; r: Review | null } | null>(null);
  const action = useAction();
  // The registration the signer holds: its code is in the signer's message during the hold.
  const [sent, setSent] = useState<string | null>(null);
  const [enabling, setEnabling] = useState(false);
  // Once the enable is sent: the environment and the keys its dialog showed, to bind next.
  const [binding, setBinding] = useState<{ env: Env; slots: EnableSlot[] } | null>(null);
  const close = () => {
    setEnabling(false);
    setBinding(null);
  };

  useEffect(() => {
    if (loaded)
      void review(hash, loaded.input)
        .then((r) => setChecked({ hash, r }))
        .catch(() => setChecked({ hash, r: null }));
  }, [loaded, hash]);

  const title = loaded?.input.manifest.strategy ?? "策略描述";
  if (!loaded)
    return (
      <>
        <DetailHead back={BACK} title={title} />
        <p className="text-muted-foreground">没有这个哈希的策略描述</p>
      </>
    );
  if (checked?.hash !== hash)
    return (
      <>
        <DetailHead back={BACK} title={title} />
        <p className="text-muted-foreground">正在核对哈希…</p>
      </>
    );
  const strategy = loaded.input.strategy;
  const rejected = strategy.versions.find((v) => v.hash === hash)?.rejected ?? null;
  const reject = async (reason: string) => {
    await rejectManifest({ data: reason === "" ? { manifest: hash } : { manifest: hash, reason } });
    await router.invalidate();
  };

  const r = checked.r;
  if (r === null)
    return (
      <>
        <DetailHead
          back={BACK}
          title={title}
          badge={rejected !== null ? <Badge>已拒绝</Badge> : <Badge tone="danger">不可签署</Badge>}
        />
        {rejected !== null ? (
          <Rows>
            <RejectedRows rejected={rejected} />
          </Rows>
        ) : (
          <>
            <p className="text-sm text-destructive">本页无法完整显示这份策略描述，不可签署。</p>
            {loaded.waiting && (
              <ActionBar>
                <Reject title="拒绝该版本" action={action} send={reject} />
              </ActionBar>
            )}
          </>
        )}
      </>
    );

  const m = r.manifest;
  const first = strategy.approvedManifest === null;

  // The environment is the human's choice in the enable dialog, never the agent's.
  // The keys shown with the enable are bound in the same dialog right after it is sent.
  const sign = (env: Env, slots: EnableSlot[]) =>
    action.run(
      "sign",
      async (step) => {
        const registration = await buildEnableV2(m, strategy.itemPublicKey, env);
        const assertion = await passkeyOver(step, registration.id);
        await submitRegistration({
          data: { registration: registration as unknown as { [key: string]: Json }, assertion },
        });
        setSent(shortCode(registration.id));
        setBinding({ env, slots });
        await router.invalidate();
      },
      "connecting",
    );

  const bind = (b: { slots: EnableSlot[] }) =>
    action.run(
      "bind",
      async (step) => {
        await sendBinding(step, m, b.slots);
        close();
        await router.invalidate();
      },
      "connecting",
    );

  const codes: [string, string][] = [["策略描述", r.codes.manifest]];
  if (r.codes.code !== null) codes.push(["代码", r.codes.code]);
  const risk = loaded.input.risk;

  const state = strategy.state.state;
  return (
    <>
      <DetailHead
        back={BACK}
        title={m.title}
        badge={
          rejected !== null ? (
            <Badge>已拒绝</Badge>
          ) : r.blocked.length > 0 ? (
            <Badge tone="danger">不可签署</Badge>
          ) : (
            <Badge tone={STATE_TONE[state]}>{LABEL[state]}</Badge>
          )
        }
      />
      {sent === null ? (
        <SignerLine
          line={r.codes.manifest}
          state={r.blocked.length > 0 ? "不可签署" : undefined}
          blocked={r.blocked.length > 0}
          rows={codes}
        />
      ) : (
        <>
          <SignerLine line={sent} state="已发送" rows={codes} />
          <Link
            to="/keys/$strategy"
            params={{ strategy: m.id }}
            className={buttonVariants({ variant: "secondary", className: "self-start" })}
          >
            录入密钥
          </Link>
        </>
      )}
      <div className="flex flex-col gap-6">
        {m.description !== "" && <p className="text-sm whitespace-pre-wrap">{m.description}</p>}
        <Rows>
          <Row label="策略">{m.id}</Row>
          <Row label="策略状态">{stateText(strategy.state)}</Row>
          <Row label="Agent">{agentLabel(loaded.agentName)}</Row>
          <Row label="Agent ID" mono>
            {loaded.input.manifest.submittedBy}
          </Row>
          <Row label="模式">{MODE[m.mode]}</Row>
          <Row label="子账户">{m.subaccount}</Row>
          <Row label="子账户 UID" mono>
            {m.subaccount_uid}
          </Row>
          <Row label="策略描述哈希" mono>
            {r.hash}
          </Row>
          {rejected !== null && <RejectedRows rejected={rejected} />}
        </Rows>
      </div>

      <Section title="密钥">
        <Rows>
          {slotLines(m).map((s) => (
            <Row key={s.slot} label={<span className="font-mono">{s.slot}</span>}>
              {`${s.venue} · ${s.access} · ${s.holder}`}
            </Row>
          ))}
        </Rows>
      </Section>

      <Section title="限额">
        <Rows>
          {limitLines(m.limits).map((l) => (
            <Row key={l.field} label={l.label} mono={l.field === "instruments"}>
              {l.value}
            </Row>
          ))}
        </Rows>
      </Section>

      <Section title="风控上限">
        <Rows>
          <Row label="文件" mono>
            {m.risk.name}
          </Row>
          <Row label="哈希" mono>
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
          <p className="text-sm text-destructive">无法显示风控文件</p>
        ) : (
          <Code name={m.risk.name} path={m.risk.name} text={risk?.text ?? ""} />
        )}
      </Section>

      <Section title="可访问的网站">
        {m.hosts.length === 0 ? (
          <p className="text-sm text-muted-foreground">无</p>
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

      <Section title="与已批准版本的差异">
        {first ? (
          <p className="text-sm text-muted-foreground">首个版本</p>
        ) : r.isApproved ? (
          <p className="text-sm text-muted-foreground">本版本即已批准版本</p>
        ) : r.changes === null ? (
          <p className="text-sm text-destructive">无法显示差异</p>
        ) : r.changes.length === 0 ? (
          <p className="text-sm text-muted-foreground">无差异</p>
        ) : (
          <Rows>
            {r.changes.map((c) => (
              <ChangeRow key={c.label} change={c} />
            ))}
          </Rows>
        )}
      </Section>

      {m.code !== undefined && (
        <Section title="策略代码">
          <Rows>
            <Row label="入口" mono>
              {m.code.entry}
            </Row>
            <Row label="策略代码哈希" mono>
              {m.code.hash}
            </Row>
          </Rows>
          {r.files === null ? (
            <p className="text-sm text-destructive">无法显示策略代码</p>
          ) : (
            <Files files={r.files} first={strategy.approvedManifest === null || r.isApproved} />
          )}
        </Section>
      )}

      {m.settings_hash !== undefined && (
        <Section title="参数">
          <Rows>
            <Row label="哈希" mono>
              {m.settings_hash}
            </Row>
          </Rows>
          {r.settings === null ? (
            <p className="text-sm text-destructive">无法显示参数</p>
          ) : (
            <>
              {r.settings.diff !== null && r.settings.diff.length > 0 && (
                <Diff name="参数" path="settings.json" lines={r.settings.diff} />
              )}
              <Code name="参数" path="settings.json" text={r.settings.text} />
            </>
          )}
        </Section>
      )}

      {rejected === null && (
        <ActionBar error={enabling ? null : (action.errorOf("sign") ?? action.errorOf("bind"))}>
          {r.blocked.length > 0 && (
            <ul className="mr-auto flex flex-col gap-3 text-sm text-destructive">
              {r.blocked.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
          {/* A version that cannot be signed may still be refused, while an agent asks for it. */}
          {loaded.waiting && sent === null && (
            <Reject title="拒绝该版本" action={action} send={reject} />
          )}
          {r.blocked.length === 0 && (
            <Button disabled={action.busy || sent !== null} onClick={() => setEnabling(true)}>
              <Fingerprint />
              启用
            </Button>
          )}
        </ActionBar>
      )}
      <Dialog
        view={!enabling ? null : binding === null ? "enable" : "bind"}
        onClose={close}
        busy={action.busy}
      >
        {enabling && binding === null && (
          <EnableView
            manifest={m}
            library={loaded.library as LibraryKey[] | null}
            action={action}
            onCancel={close}
            onEnable={sign}
          />
        )}
        {enabling && binding !== null && (
          <BindView
            manifest={m}
            env={binding.env}
            slots={binding.slots}
            action={action}
            onCancel={close}
            onBind={() => bind(binding)}
          />
        )}
      </Dialog>
    </>
  );
}
