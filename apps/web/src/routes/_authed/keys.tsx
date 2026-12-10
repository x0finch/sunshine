import { Link, createFileRoute } from "@tanstack/react-router";
import { Title } from "@/components/rows";
import { listAgentStrategies } from "@/lib/server/console-fns";
import { stateText } from "@/lib/strategy-state";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/keys")({
  // Only an approved manifest names slots a key can be entered for.
  loader: async () => ({
    strategies: (await listAgentStrategies())
      .map((a) => a.strategy)
      .filter((s) => s.approvedManifest !== null),
  }),
  head,
  component: Keys,
});

function Keys() {
  const { strategies } = Route.useLoaderData();
  return (
    <>
      <Title as="h1">交易所密钥</Title>
      {strategies.length === 0 ? (
        <p className="text-muted-foreground">暂无策略</p>
      ) : (
        <ul className="flex flex-col gap-3 text-sm">
          {strategies.map((s) => (
            <li key={s.id} className="flex items-baseline justify-between gap-6">
              <Link to="/keys/$strategy" params={{ strategy: s.id }} className="underline">
                {s.id}
              </Link>
              <span className="text-muted-foreground">{stateText(s.state)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
