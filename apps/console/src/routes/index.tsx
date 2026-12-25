import { label } from "@sunshine/shared/machine";
import type { StrategyRecord } from "@sunshine/shared/records";
import { amount, decimals, together } from "@sunshine/shared/funds";
import { cn } from "@sunshine/kit/utils";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { CircleStop, ListFilter } from "lucide-react";
import { useState } from "react";
import { queries, useOwner } from "@/api";
import { Areas, coinsOf, Held, rise, useDays } from "@/parts/areas";
import { STOP, useAsk } from "@/parts/confirm";
import { Choices, Empty, Item, Label, Loading, More, Page, Parts, Row } from "@/parts/frame";
import { ago, dayBack, isStopped, STANDING, standing } from "@/words";

export const Route = createFileRoute("/")({ component: Overview });

/** What there is by coin. The page's title and the figures are the chart's own tooltip. */
function Hero(p: {
  strategies: StrategyRecord[];
  back: number | null;
  setBack: (n: number | null) => void;
}) {
  const [span, setSpan] = useState(30);
  const days = useDays();
  const running = p.strategies.filter((s) => s.state !== "off");
  const lines = coinsOf(running)
    .slice(0, 3)
    .map(([coin, hue]) => ({
      coin,
      hue,
      list: together(running.filter((s) => s.funds?.coin === coin).map((s) => days(s, span).list)),
    }))
    .filter((l) => l.list.length > 0);
  if (!lines.length) return null;
  return (
    <section aria-label="资金">
      <div className="px-5 text-[0.8125rem] leading-5 tabular-nums">
        {lines.map((l) => {
          const now = l.list.at(-1 - (p.back ?? 0));
          return (
            <p key={l.coin} className="flex items-center gap-2">
              <i className={cn("size-[0.4375rem] rounded-full", l.hue[0])} />
              {now === undefined ? "—" : amount(now, decimals(l.list.at(-1)!))} {l.coin}
            </p>
          );
        })}
      </div>
      <Areas
        lines={lines.map((l) => ({ hue: l.hue, part: rise(l.list) }))}
        label={`${lines.map((l) => l.coin).join("、")} 资金历史`}
        {...{ span, setSpan, back: p.back, setBack: p.setBack }}
      />
    </section>
  );
}

/** What it is doing, or what keeps it from it. */
const doing = (s: StrategyRecord): [string, bad?: boolean] => {
  if (s.state === "off") return [`${ago(s.updated_at)}还在运行`];
  if (s.state !== "running") return [label("strategy_run", s.state), s.state === "restarting"];
  if (s.trouble) return [s.trouble.split("，")[0]!, true];
  if (s.health === "failing") return [label("strategy_health", s.health), true];
  return [s.own_label];
};

const SHOWN = { ...STANDING, all: "全部" } as const;
type Shown = keyof typeof SHOWN;

function Overview() {
  const { data } = useQuery(queries.board);
  const owner = useOwner();
  const ask = useAsk();
  const [back, setBack] = useState<number | null>(null);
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
      title={dayBack(back ?? 0)}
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
          <Hero strategies={data.strategies} back={back} setBack={setBack} />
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
