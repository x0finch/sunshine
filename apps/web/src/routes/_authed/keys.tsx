import { Link, createFileRoute } from "@tanstack/react-router";
import { Title } from "@/components/rows";
import { listAgentStrategies } from "@/lib/server/console-fns";

export const Route = createFileRoute("/_authed/keys")({
  loader: async () => ({ strategies: (await listAgentStrategies()).map((a) => a.strategy) }),
  head: () => ({ meta: [{ title: "密钥 · Sunshine" }] }),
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
              {s.approvedManifest === null ? (
                <span>{s.id}</span>
              ) : (
                <Link to="/keys/$strategy" params={{ strategy: s.id }} className="underline">
                  {s.id}
                </Link>
              )}
              <span className="text-muted-foreground">
                {s.approvedManifest === null ? "未批准" : "已批准"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
