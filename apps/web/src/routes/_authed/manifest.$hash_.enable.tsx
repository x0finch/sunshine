import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Crumbs } from "@/components/approval-parts";
import { EnablePage, SourceEnablePage } from "@/components/enable-view";
import type { Env } from "@/lib/env";
import type { LibraryKey } from "@/lib/library";
import { isSource } from "@/lib/manifest";
import { buildEnable, type EnableKeys } from "@/lib/registration";
import { review, type Review } from "@/lib/review";
import { buildSourceEnable } from "@/lib/source-enable";
import {
  getLibrary,
  getReview,
  listHeld,
  submitRegistration,
  submitSourceEnable,
  type Json,
} from "@/lib/server/console-fns";
import { passkeyOver, useAction } from "@/lib/use-action";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/manifest/$hash_/enable")({
  loader: async ({ params }) => {
    const [review, library, held] = await Promise.all([
      getReview({ data: params.hash }),
      getLibrary().catch(() => null),
      listHeld().catch(() => null),
    ]);
    return review === null
      ? null
      : {
          ...review,
          library: library?.keys ?? null,
          names: library?.subaccounts ?? {},
          holdSecs: held?.holdSecs ?? 10,
        };
  },
  head,
  component: Enable,
});

function Enable() {
  const loaded = Route.useLoaderData();
  const { hash } = Route.useParams();
  const navigate = useNavigate();
  const action = useAction();
  const [checked, setChecked] = useState<{ hash: string; r: Review | null } | null>(null);
  useEffect(() => {
    if (loaded)
      void review(hash, loaded.input)
        .then((r) => setChecked({ hash, r }))
        .catch(() => setChecked({ hash, r: null }));
  }, [loaded, hash]);

  const name = loaded?.input.strategy.name ?? loaded?.input.manifest.strategy ?? "策略";
  const r = checked?.hash === hash ? checked.r : undefined;
  if (!loaded || r === undefined || r === null)
    return (
      <div className="flex flex-col gap-6">
        <Crumbs
          items={[
            { label: "审批", to: "/approvals", search: { tab: "strategies" } },
            { label: name },
          ]}
        />
        <p className="text-muted-foreground">
          {!loaded
            ? "没有这个哈希的策略描述"
            : r === undefined
              ? "正在核对哈希…"
              : "本页无法完整显示这份策略描述，不可启用。"}
        </p>
      </div>
    );

  const strategy = loaded.input.strategy;
  // Replace the form in history: Back after signing must not offer the same enable again.
  const signed = () =>
    navigate({ to: "/manifest/$hash", params: { hash }, search: { after: 1 }, replace: true });
  // The environment and the two keys are the human's choice here, never the agent's.
  const sign = (env: Env, keys: EnableKeys) =>
    action.run(
      "sign",
      async (step) => {
        const registration = await buildEnable(r.manifest, strategy.itemPublicKey, env, keys);
        const assertion = await passkeyOver(step, registration.id);
        await submitRegistration({
          data: { registration: registration as unknown as { [key: string]: Json }, assertion },
        });
        await signed();
      },
      "connecting",
    );
  const m = r.manifest;
  if (isSource(m))
    return (
      <SourceEnablePage
        source={strategy.id}
        name={name}
        hash={hash}
        version={r.version}
        readKey={m.read_key === true}
        library={loaded.library as LibraryKey[] | null}
        names={loaded.names}
        holdSecs={loaded.holdSecs}
        hosts={r.hosts}
        blocked={r.blocked}
        action={action}
        onEnable={(env, key) =>
          action.run(
            "sign",
            async (step) => {
              const request = await buildSourceEnable(m, env, key);
              const assertion = await passkeyOver(step, request.id);
              await submitSourceEnable({
                data: { request: request as unknown as { [key: string]: Json }, assertion },
              });
              await signed();
            },
            "connecting",
          )
        }
      />
    );
  return (
    <EnablePage
      strategy={strategy.id}
      name={name}
      hash={hash}
      version={r.version}
      library={loaded.library as LibraryKey[] | null}
      names={loaded.names}
      holdSecs={loaded.holdSecs}
      hosts={r.hosts}
      blocked={r.blocked}
      action={action}
      onEnable={sign}
    />
  );
}
