import { useRefreshWhile } from "@/lib/use-refresh";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Crumbs } from "@/components/approval-parts";
import { useNext } from "@/components/use-next";
import { VersionPage } from "@/components/version-page";
import { agentLabel } from "@/lib/enable-row";
import { ENV_LABEL } from "@/lib/env";
import { keyName, subaccountTitle, type LibraryKey } from "@/lib/library";
import { isSource, KIND, readKeyWord, scheduleText } from "@/lib/manifest";
import { review, type Review } from "@/lib/review";
import { getLibrary, getReview, rejectManifest, undoRequest } from "@/lib/server/console-fns";
import { versionActivity, versionStage, type VersionFacts } from "@/lib/story";
import { useAction } from "@/lib/use-action";
import { useClock } from "@/lib/use-clock";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/manifest/$hash")({
  // `after`: the human enabled it from the enable page; once it is live the page moves on.
  validateSearch: (q: Record<string, unknown>): { after?: 1 } =>
    q.after === 1 ? { after: 1 } : {},
  loader: async ({ params }) => {
    const [review, library] = await Promise.all([
      getReview({ data: params.hash }),
      // Without the library the version is still shown; only the keys' names wait for it.
      getLibrary().catch(() => null),
    ]);
    return review === null
      ? null
      : { ...review, library: library?.keys ?? null, names: library?.subaccounts ?? {} };
  },
  head,
  component: ManifestReview,
});

/** The file the entry names: the one a reviewer reads first. */
function entryPath(entry: string): string {
  return `${entry.split(":")[0]!.replaceAll(".", "/")}.py`;
}

const MOVING = new Set(["signing", "held", "starting", "restarting"]);

// The route keeps its component when the next version opens in it, so each version gets its
// own: what the human did and the auto-advance belong to one version.
function ManifestReview() {
  const { hash } = Route.useParams();
  return <ManifestPage key={hash} hash={hash} />;
}

// How long the page trusts its own word that the human just enabled this version, until the
// signer's registration shows: past it, the page says what the rows say.
const SENT_MS = 30_000;

function ManifestPage({ hash }: { hash: string }) {
  const loaded = Route.useLoaderData();
  const { after } = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  // Read once and taken off the address, so Back or a reload never re-arms the move on.
  const [arrived] = useState(() => (after === 1 ? Date.now() : null));
  useEffect(() => {
    if (after === 1) void navigate({ search: {}, replace: true });
  }, [after, navigate]);
  // Kept with the hash it was computed for, so another version's result is never shown.
  const [checked, setChecked] = useState<{ hash: string; r: Review | null } | null>(null);
  const action = useAction();
  const next = useNext({ kind: "version", hash });
  const [acted, setActed] = useState(arrived !== null);

  useEffect(() => {
    if (loaded)
      void review(hash, loaded.input)
        .then((r) => setChecked({ hash, r }))
        .catch(() => setChecked({ hash, r: null }));
  }, [loaded, hash]);

  const now = useClock();
  const sent = arrived !== null && now - arrived < SENT_MS;
  const facts = loaded && checked?.hash === hash ? factsOf(loaded, hash, checked.r, sent) : null;
  const stage = facts === null ? null : versionStage(facts, now);

  // While the signer and the engine take it up, read again every few seconds.
  const moving = stage !== null && MOVING.has(stage.kind);
  useRefreshWhile(moving ? stage.kind : "");

  // Once the human's part is over, on to the next thing that waits.
  const moved = useRef(false);
  const settled = stage !== null && ["live", "rejected", "refused", "off"].includes(stage.kind);
  useEffect(() => {
    if (!acted || !settled || moved.current) return;
    moved.current = true;
    void next.go();
  }, [acted, settled, next]);

  const name = loaded?.input.strategy.name ?? loaded?.input.manifest.strategy ?? "策略";
  if (!loaded)
    return (
      <Head name="策略">
        <p className="text-muted-foreground">没有这个哈希的策略描述</p>
      </Head>
    );
  if (checked?.hash !== hash || facts === null || stage === null)
    return (
      <Head name={name}>
        <p className="text-muted-foreground">正在核对哈希…</p>
      </Head>
    );
  const r = checked.r;
  const reject = async (reason: string) => {
    await rejectManifest({ data: reason === "" ? { manifest: hash } : { manifest: hash, reason } });
    setActed(true);
    await router.invalidate();
  };
  if (r === null)
    return (
      <Head name={name}>
        <p className="text-sm text-destructive">本页无法完整显示这份策略描述，不可启用。</p>
      </Head>
    );

  const m = r.manifest;
  const strategy = loaded.input.strategy;
  const source = isSource(m);
  // A data source's enable is held by the supervisor, which takes an undo from this page.
  const held = strategy.registration?.request;
  const undo =
    source && held !== undefined
      ? () =>
          action.run(
            "undo",
            async () => {
              await undoRequest({ data: held });
              await router.invalidate();
            },
            "sending",
          )
      : undefined;
  const first = strategy.approvedManifest === null;
  const approvedAt = strategy.versions.findIndex((x) => x.hash === strategy.approvedManifest);
  const uid = strategy.subaccountUid ?? null;
  const env = strategy.env ?? "demo";
  return (
    <VersionPage
      name={name}
      hash={hash}
      version={r.version}
      title={m.title}
      description={m.description}
      stage={stage}
      agent={facts.agent}
      replaces={r.replaces}
      overtakenBy={r.overtakenBy}
      run={
        strategy.enabled && strategy.approvedManifest === hash
          ? `${ENV_LABEL[env]}${uid === null ? "" : `，子账户 ${subaccountTitle(uid, loaded.names)}`}`
          : null
      }
      activity={versionActivity(facts, now)}
      now={now}
      code={
        m.code === undefined
          ? null
          : {
              first: entryPath(m.code.entry),
              files:
                r.files === null
                  ? null
                  : first || r.isApproved
                    ? r.files.map((f) => ({ ...f, state: "same" as const }))
                    : r.files,
              note: first
                ? "首个版本，全部是新增"
                : r.isApproved
                  ? "这是已批准的版本"
                  : `和已批准的 v${approvedAt + 1} 比`,
            }
      }
      hosts={r.hosts}
      holder={source ? "supervisor" : "signer"}
      holdsKey={!source || m.read_key === true}
      facts={
        source
          ? [
              { label: "类型", value: KIND.source },
              { label: "读取", value: scheduleText(m.run) },
              { label: "密钥", value: readKeyWord(m) },
            ]
          : undefined
      }
      onUndo={undo}
      blocked={r.blocked.filter((b) => !b.startsWith("已被 "))}
      rejectable={loaded.waiting}
      action={action}
      onReject={reject}
      nothingElse={next.nothingElse}
    />
  );
}

function Head(props: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      <Crumbs
        items={[
          { label: "审批", to: "/approvals", search: { tab: "strategies" } },
          { label: props.name },
        ]}
      />
      {props.children}
    </div>
  );
}

type Loaded = NonNullable<ReturnType<typeof Route.useLoaderData>>;

/** What the story of the version is told from. */
function factsOf(loaded: Loaded, hash: string, r: Review | null, sent: boolean): VersionFacts {
  const s = loaded.input.strategy;
  const keys = s.registration?.keys ?? null;
  const readKey = s.registration?.readKey ?? null;
  const library = (loaded.library ?? []) as LibraryKey[];
  const named = (id: string) => {
    const k = library.find((x) => x.keyId === id);
    return k === undefined ? id.slice(0, 8) : keyName(k);
  };
  return {
    hash,
    version: r?.version ?? null,
    overtakenBy: r?.overtakenBy ?? null,
    replaces: r?.replaces ?? null,
    agent: agentLabel(loaded.agentName),
    versions: s.versions,
    strategy: s,
    keyNames: keys === null ? null : { trade: named(keys.trade), read: named(keys.read) },
    readKeyName: readKey === null ? null : named(readKey),
    holder: s.source === true ? "supervisor" : "signer",
    sent,
  };
}
