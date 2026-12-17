import { Button } from "@sunshine/ui/components/motion/button";
import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { AgentCardView } from "@/components/agent-card";
import { DefaultCardView } from "@/components/dashboard-card";
import { Empty, PageHead, Section } from "@/components/page";
import { Pending } from "@/components/route-states";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import {
  NO_CARDS,
  PROPOSED_TITLE,
  defaultCards,
  drawCard,
  proposedLine,
  type StoredCard,
} from "@/lib/dashboard";
import { runBoard } from "@/lib/run-board";
import { getDashboard, removeDashboardCard, showDashboardCard } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { useAction } from "@/lib/use-action";

export const Route = createFileRoute("/_authed/dashboard")({
  loader: () => getDashboard(),
  head,
  pendingComponent: Pending,
  component: Dashboard,
});

/** The cards agents proposed: each is drawn only once the human chose to show it. */
function Proposed(props: {
  cards: StoredCard[];
  busy: boolean;
  onShow: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  return (
    <Section title={PROPOSED_TITLE}>
      <Table
        label={PROPOSED_TITLE}
        cols="minmax(10rem,1.4fr) 5rem minmax(8rem,1fr) minmax(6rem,1fr) auto"
        head={["卡片", "样式", "数据来自", "提交者", ""]}
      >
        {props.cards.map((c) => {
          const line = proposedLine(c);
          return (
            <Tr key={line.id} className="lg:min-h-16">
              <Td className={cn(PHONE.title, "font-medium")}>
                <span className="truncate">{line.title}</span>
              </Td>
              <Td className={PHONE.hidden}>{line.view}</Td>
              <Td className={PHONE.meta}>
                <Muted>{line.source}</Muted>
              </Td>
              <Td className={PHONE.hidden}>
                <Muted>{line.by}</Muted>
              </Td>
              <Td className={cn(PHONE.side, "gap-2")}>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={props.busy}
                  onClick={() => props.onRemove(line.id)}
                >
                  移除
                </Button>
                <Button size="sm" disabled={props.busy} onClick={() => props.onShow(line.id)}>
                  显示
                </Button>
              </Td>
            </Tr>
          );
        })}
      </Table>
    </Section>
  );
}

/** What every enabled strategy and data source last said of itself, side by side. */
function Dashboard() {
  const facts = Route.useLoaderData();
  const router = useRouter();
  const action = useAction();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const board = runBoard({ strategies: facts.strategies, reports: facts.reports, now });
  const cards = defaultCards({
    rows: board.rows,
    maxAge: facts.maxAge,
    history: facts.history,
    now,
  });
  const reports = new Map(facts.reports.map((r) => [r.strategy, r.report]));
  const decide = (key: string, id: string, send: typeof showDashboardCard) =>
    void action.run(
      `${key} ${id}`,
      async () => {
        await send({ data: id });
        await router.invalidate();
      },
      "sending",
    );
  const { shown, proposed } = facts.cards;
  return (
    <>
      <PageHead title="看板" />
      {action.error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {action.error}
        </p>
      )}
      {cards.length === 0 && shown.length === 0 ? (
        <Empty>{NO_CARDS}</Empty>
      ) : (
        <div className="grid gap-x-16 gap-y-12 lg:grid-cols-2">
          {cards.map((card) => (
            <DefaultCardView key={card.id} card={card} now={now} />
          ))}
          {shown.map((stored) => (
            <AgentCardView
              key={stored.card.id}
              stored={stored}
              drawing={drawCard(
                stored.card,
                reports.get(stored.card.source) ?? null,
                facts.history,
              )}
              now={now}
              busy={action.busy}
              onRemove={() => decide("remove", stored.card.id, removeDashboardCard)}
            />
          ))}
        </div>
      )}
      {proposed.length > 0 && (
        <Proposed
          cards={proposed}
          busy={action.busy}
          onShow={(id) => decide("show", id, showDashboardCard)}
          onRemove={(id) => decide("remove", id, removeDashboardCard)}
        />
      )}
    </>
  );
}
