import { label } from "@sunshine/shared/machine";
import type { StrategyRecord } from "@sunshine/shared/records";
import { amount, decimals } from "@sunshine/shared/funds";
import { cn } from "@sunshine/kit/utils";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { CircleStop, ListFilter } from "lucide-react";
import { useState } from "react";
import { queries, useOwner } from "@/api";
import { coinsOf, Held, History, useHistory } from "@/parts/areas";
import { STOP, useAsk } from "@/parts/confirm";
import { Choices, Empty, Item, Label, Loading, More, Page, Parts, Row } from "@/parts/frame";
import { ago, isStopped, STANDING, standing } from "@/words";

export const Route = createFileRoute("/")({ component: Overview });

/** What there is by coin. The page's title and the figures are the chart's own tooltip. */
function Hero({ of: h }: { of: ReturnType<typeof useHistory> }) {
  if (!h.lines.length) return null;
  return (
    <section aria-label="资金">
      <div className="px-5 text-[0.8125rem] leading-5 tabular-nums">
        {h.lines.map((l) => {
          const now = l.list.at(-1 - (h.back ?? 0));
          return (
            <p key={l.coin} className="flex items-center gap-2">
              <i className={cn("size-[0.4375rem] rounded-full", l.hue[0])} />
              {now === undefined ? "—" : amount(now, decimals(l.list.at(-1)!))} {l.coin}
            </p>
          );
        })}
      </div>
      <History of={h} label={`${h.lines.map((l) => l.coin).join("、")} 资金历史`} />
    </section>
  );
}

/** What it is doing, or what keeps it from it. */
const doing = (s: StrategyRecord): [string, bad?: boolean] => {
  if (s.state === "off") return [`${ago(s.updated_at)}还在运行`];
  if (s.state !== "running") return [label("strategy_run", s.state), s.state === "restarting"];
  if (s.trouble) return [s.trouble.split("，")[0]!, true];
  if (s.health === "failing") return [label("strategy_health", s.health), true];
  // Its funds stand at the right already.
  const says = s.overview.filter((o) => o.unit !== s.funds?.coin || typeof o.value !== "number");
  return [s.own_label || says.map(shown).join("，") || label("strategy_run", s.state)];
};
/** One of the few things it puts here, in its own words. A sentence needs no name before it. */
const shown = ({ label: name, value, unit }: StrategyRecord["overview"][number]): string =>
  typeof value === "string"
    ? value
    : `${name} ${value === null ? "—" : typeof value === "boolean" ? (value ? "是" : "否") : +value.toFixed(6)}${unit}`;

const SHOWN = { ...STANDING, all: "全部" } as const;
type Shown = keyof typeof SHOWN;

function Overview() {
  const { data } = useQuery(queries.board);
  const owner = useOwner();
  const ask = useAsk();
  const running = data?.strategies.filter((s) => s.state !== "off") ?? [];
  const history = useHistory(
    coinsOf(running)
      .slice(0, 3)
      .map(([coin, hue]) => ({ coin, hue, of: running.filter((s) => s.funds?.coin === coin) })),
  );
  const stopped = isStopped(data);
  // Until the reader picks another, the list follows the emergency stop, and does so again when it
  // is pressed or lifted.
  const [picked, pick] = useState<{ show: Shown; stopped: boolean } | null>(null);
  const first = stopped ? "paused" : "running";
  const show = picked?.stopped === stopped ? picked.show : first;
  if (!data) return <Loading title="今天" />;
  const list = data.strategies.filter((s) => show === "all" || standing(s, stopped) === show);
  return (
    <Page
      title={history.when}
      more={
        owner &&
        !stopped &&
        !data.stopping && (
          <Item icon={CircleStop} danger onSelect={() => ask(STOP)}>
            紧急停止
          </Item>
        )
      }
    >
      {data.strategies.length > 0 ? (
        <>
          <Hero of={history} />
          <Label
            right={
              <More label="过滤策略" icon={ListFilter} small on={show !== first}>
                <Choices
                  value={show}
                  items={(Object.keys(SHOWN) as Shown[]).map((k) => [k, SHOWN[k]] as const)}
                  set={(k) => pick({ show: k, stopped })}
                />
              </More>
            }
          >
            {SHOWN[show]}策略
          </Label>
        </>
      ) : (
        <Empty>还没有策略</Empty>
      )}
      {list.map((s) => {
        const [text, bad] = doing(s);
        const at = standing(s, stopped);
        return (
          <Row
            key={s.id}
            to={`/strategies/${s.id}`}
            dim={s.state === "off"}
            title={s.name}
            under={
              <Parts>
                {show === "all" && (
                  <span className={at === "paused" ? "text-warning" : ""}>{STANDING[at]}</span>
                )}
                <span className={bad ? "text-destructive" : ""}>{text}</span>
              </Parts>
            }
            right={<Held s={s} />}
          />
        );
      })}
      {data.strategies.length > 0 && !list.length && (
        <p className="px-5 py-4 text-sm text-dim">没有{SHOWN[show]}的策略</p>
      )}
    </Page>
  );
}
