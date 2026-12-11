import { Link, createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { KeyDialog, SlotTable, slotsOf, useApproved } from "@/components/key-slots";
import { Empty, PageHead } from "@/components/page";
import type { Manifest } from "@/lib/manifest";
import { listAgentStrategies } from "@/lib/server/console-fns";
import type { AgentStrategy } from "@/lib/server/manifests";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/keys")({
  // Only an approved manifest names slots a key can be entered for.
  loader: async () => ({
    strategies: (await listAgentStrategies()).filter((a) => a.strategy.approvedManifest !== null),
  }),
  head,
  component: Keys,
});

type Entering = { a: AgentStrategy; manifest: Manifest; slot: string };

/**
 * One strategy's slots under the subaccount they are for: the account's name, its uid under
 * it, the strategy on the right.
 */
export function KeyGroup(props: { a: AgentStrategy; onEnter: (e: Entering) => void }) {
  const { a } = props;
  const manifest = useApproved(a);
  const id = a.strategy.id;
  return (
    <section aria-label={id} className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-6">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="truncate text-base font-medium">
            {manifest?.subaccount ?? a.strategy.subaccount}
          </h2>
          {manifest && (
            <span className="truncate font-mono text-sm text-muted-foreground">
              {manifest.subaccount_uid}
            </span>
          )}
        </div>
        <Link
          to="/keys/$strategy"
          params={{ strategy: id }}
          className="min-w-0 truncate text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          {id}
        </Link>
      </div>
      {manifest === undefined ? (
        <p className="text-sm text-muted-foreground">正在核对策略描述…</p>
      ) : manifest === null ? (
        <p className="text-sm text-destructive">
          已批准的策略描述与引擎给出的哈希不符，不可录入密钥。
        </p>
      ) : (
        <SlotTable
          strategy={id}
          slots={slotsOf(a, manifest)}
          onEnter={(slot) => props.onEnter({ a, manifest, slot })}
        />
      )}
    </section>
  );
}

function Keys() {
  const { strategies } = Route.useLoaderData();
  const [entering, setEntering] = useState<Entering | null>(null);
  return (
    <>
      <PageHead title="密钥" />
      {strategies.length === 0 ? (
        <Empty>暂无已批准的策略</Empty>
      ) : (
        <div className="flex flex-col gap-12">
          {strategies.map((a) => (
            <KeyGroup key={a.strategy.id} a={a} onEnter={setEntering} />
          ))}
        </div>
      )}
      <KeyDialog open={entering} onClose={() => setEntering(null)} />
    </>
  );
}
