// The dashboard's page: the default cards, the cards a human chose to show, then the proposed
// ones. The route reads the facts and sends the human's choices; this only shows them.
import { Button } from "@sunshine/ui/components/motion/button";
import { cn } from "@sunshine/ui/lib/utils";
import { AgentCardView } from "@/components/agent-card";
import { DefaultCardView } from "@/components/dashboard-card";
import { DashboardGrid, type GridCell } from "@/components/dashboard-grid";
import { Empty, PageHead, Section } from "@/components/page";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import {
  NO_CARDS,
  PROPOSED_TITLE,
  defaultCards,
  drawCard,
  proposedLine,
  type History,
  type StoredCard,
} from "@/lib/dashboard";
import {
  ARRANGED,
  RESET_LAYOUT,
  agentCardKey,
  unplaced,
  type Arranged,
  type Placed,
  type StoredLayouts,
} from "@/lib/dashboard-layout";
import { runBoard, type LiveStrategy, type ReportRow } from "@/lib/run-board";

export interface DashboardFacts {
  strategies: LiveStrategy[];
  reports: ReportRow[];
  maxAge: Record<string, number>;
  history: History[];
  cards: { shown: StoredCard[]; proposed: StoredCard[] };
  layout: StoredLayouts;
  /** The server's clock at the read, ISO. */
  now: string;
}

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
        cols="minmax(10rem,1.4fr) 5rem minmax(8rem,1fr) minmax(6rem,1fr) 8rem"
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
              <Td className={cn(PHONE.side, "justify-end gap-2")}>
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
export function DashboardView(props: {
  facts: DashboardFacts;
  /** Where the human left the cards: what was kept, then every move since. */
  layout: StoredLayouts;
  busy: boolean;
  error: string | null;
  onShow: (id: string) => void;
  onRemove: (id: string) => void;
  onArranged: (bp: Arranged, placed: Placed[]) => void;
  onSaveLayout: (bp: Arranged, placed: Placed[]) => void;
  onResetLayout: () => void;
}) {
  const { facts } = props;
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
  const { shown, proposed } = facts.cards;
  const cells: GridCell[] = [
    ...cards.map((card): GridCell => ({
      key: card.id,
      kind: "default",
      node: (open) => <DefaultCardView card={card} now={now} open={open} />,
    })),
    ...shown.map((stored): GridCell => ({
      key: agentCardKey(stored.card.id),
      kind: stored.card.view.kind,
      node: () => (
        <AgentCardView
          stored={stored}
          drawing={drawCard(stored.card, reports.get(stored.card.source) ?? null, facts.history)}
          now={now}
          busy={props.busy}
          onRemove={() => props.onRemove(stored.card.id)}
        />
      ),
    })),
  ];
  const arranged = ARRANGED.some((bp) => !unplaced(bp, cells, props.layout));
  return (
    <>
      <PageHead
        title="看板"
        action={
          arranged ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={props.busy}
              onClick={props.onResetLayout}
              className="max-sm:hidden"
            >
              {RESET_LAYOUT}
            </Button>
          ) : undefined
        }
      />
      {props.error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {props.error}
        </p>
      )}
      {cells.length === 0 ? (
        <Empty>{NO_CARDS}</Empty>
      ) : (
        <DashboardGrid
          cells={cells}
          stored={props.layout}
          onArranged={props.onArranged}
          onSave={props.onSaveLayout}
        />
      )}
      {proposed.length > 0 && (
        <Proposed
          cards={proposed}
          busy={props.busy}
          onShow={props.onShow}
          onRemove={props.onRemove}
        />
      )}
    </>
  );
}
