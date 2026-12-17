import { createFileRoute } from "@tanstack/react-router";
import { CommandMenu } from "@/components/command-menu";
import { RunPending } from "@/components/route-states";
import { useStrategyActions } from "@/components/strategy-actions";
import { Block, Line, StrategyReport } from "@/components/strategy-report";
import { Unread } from "@/components/unread";
import { RunHead } from "@/components/run-tabs";
import { Empty } from "@/components/page";
import { StateWord } from "@/components/state-word";
import { beatText, runBoard, runState } from "@/lib/run-board";
import {
  getAgentStrategy,
  listSubaccountNames,
  getCommands,
  getRunBoard,
} from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { soft } from "@/lib/soft";
import { useRefresh } from "@/lib/use-refresh";

export const Route = createFileRoute("/_authed/run/$id")({
  loader: async ({ params }) => {
    // The board's facts are the page; the rest are blocks that may fail on their own.
    const [facts, commands, agent, names] = await Promise.all([
      getRunBoard(),
      soft(getCommands({ data: params.id })),
      soft(getAgentStrategy({ data: params.id })),
      listSubaccountNames().catch(() => null),
    ]);
    return { facts, commands, agent, names };
  },
  head,
  pendingComponent: RunPending,
  component: Run,
});

/** One live strategy: what it says of itself, and whether its warden is alive. */
function Run() {
  const { facts, commands, agent, names } = Route.useLoaderData();
  const { id } = Route.useParams();
  useRefresh();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const board = runBoard({ ...facts, now });
  const r = board.rows.find((row) => row.id === id);
  const own = useStrategyActions({ a: agent, names });
  if (r === undefined)
    return (
      <>
        <RunHead id={id} current="run" />
        <Empty>没有这个名称的上线策略</Empty>
      </>
    );
  const state = runState(r);

  return (
    <>
      <RunHead
        id={id}
        name={r.name}
        current="run"
        env={r.env}
        version={r.version}
        orders={!r.source}
        state={<StateWord tone={state.tone}>{state.word}</StateWord>}
        actions={
          commands === null ? (
            <Unread />
          ) : (
            <>
              {/* A phone keeps the strip above its navigation to the menu: these go here. */}
              <div className="flex gap-3 md:hidden">{own.pills}</div>
              <CommandMenu strategy={id} name={r.name} commands={commands} more={own.pills} />
            </>
          )
        }
      />

      {/* ≥1280 px two columns: what the strategy reports of itself on the left, its warden's
          health on the right. */}
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] xl:gap-x-16">
        <div className="flex min-w-0 flex-col gap-12">
          <StrategyReport
            strategy={id}
            report={r.report}
            madeAt={r.madeAt}
            now={now}
            source={r.source}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-12">
          <Block title="健康">
            <dl className="flex flex-col gap-2">
              <Line label="心跳">
                <span className={r.heartbeat.lost ? "text-destructive" : undefined}>
                  {r.running && !r.heartbeat.reported ? "未上报" : beatText(r.heartbeat)}
                </span>
              </Line>
            </dl>
          </Block>
        </div>
      </div>
      {/* Room for the strip a phone keeps above its navigation. */}
      <div aria-hidden className="h-16 md:hidden" />
      {own.dialog}
    </>
  );
}
