import { createFileRoute } from "@tanstack/react-router";
import { DefaultCardView } from "@/components/dashboard-card";
import { Empty, PageHead } from "@/components/page";
import { Pending } from "@/components/route-states";
import { NO_CARDS, defaultCards } from "@/lib/dashboard";
import { runBoard } from "@/lib/run-board";
import { getDashboard } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/dashboard")({
  loader: () => getDashboard(),
  head,
  pendingComponent: Pending,
  component: Dashboard,
});

/** What every enabled strategy and data source last said of itself, side by side. */
function Dashboard() {
  const facts = Route.useLoaderData();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const board = runBoard({ strategies: facts.strategies, reports: facts.reports, now });
  const cards = defaultCards({
    rows: board.rows,
    maxAge: facts.maxAge,
    history: facts.history,
    now,
  });
  return (
    <>
      <PageHead title="看板" />
      {cards.length === 0 ? (
        <Empty>{NO_CARDS}</Empty>
      ) : (
        <div className="grid gap-x-16 gap-y-12 lg:grid-cols-2">
          {cards.map((card) => (
            <DefaultCardView key={card.id} card={card} now={now} />
          ))}
        </div>
      )}
    </>
  );
}
