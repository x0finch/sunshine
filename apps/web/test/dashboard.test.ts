// The dashboard (看板) as a human meets it: one card for every enabled strategy and data source,
// each drawn from what it last reported of itself and the readings kept of it. A source whose
// reading is older than its manifest allows is read again as the page opens.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import type { DashboardCard, Report } from "@sunshine/signer/contracts";
import { NAV, TABS, UNDER_ME, sectionOf } from "@/components/shell";
import {
  MISSING,
  NO_CARDS,
  PROPOSED_TITLE,
  TREND_DAYS,
  VIEW_WORD,
  defaultCards,
  donutShares,
  drawCard,
  freshness,
  needsRefresh,
  proposedLine,
  tickText,
  trendLabel,
  trendOf,
  type History,
  type Sample,
} from "@/lib/dashboard";
import { runBoard } from "@/lib/run-board";
import { titleOf } from "@/lib/titles";

const NOW = Date.parse("2026-12-17T09:00:00Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const report = (over: Partial<Report> = {}): Report => ({
  version: 1,
  summary: "BTC 领口期权 3 组",
  metrics: [
    { name: "隐含波动率", value: 0.52, kind: "percent" },
    { name: "最优成本", value: 120.5, kind: "price", unit: "USDT" },
    { name: "下次读取", value: NOW / 1000 + 300, kind: "time" },
  ],
  ...over,
});

const sample = (minutesAgo: number, iv: number, cost?: number): Sample => ({
  at: at(minutesAgo),
  figures: [
    { name: "隐含波动率", value: iv, kind: "percent" },
    ...(cost === undefined
      ? []
      : [{ name: "最优成本", value: cost, kind: "price" as const, unit: "USDT" }]),
  ],
});

const cards = (input: {
  reports?: { strategy: string; report: Report | null; madeAt: string | null }[];
  maxAge?: Record<string, number>;
  history?: History[];
}) => {
  const board = runBoard({
    strategies: [
      {
        id: "Collars-001",
        name: "领口报价",
        lifecycle: { state: "running" },
        beatSecs: 60,
        source: true,
      },
      { id: "SmaStrike-002", name: "均线卖方", lifecycle: { state: "running" }, beatSecs: 60 },
    ],
    reports: (input.reports ?? []).map((r) => ({ ...r, beatAt: at(0) })),
    now: NOW,
  });
  return defaultCards({
    rows: board.rows,
    maxAge: input.maxAge ?? {},
    history: input.history ?? [],
    now: NOW,
  });
};

describe("the dashboard's default cards", () => {
  test("one for every enabled strategy and data source, with what it said and a source labelled", () => {
    const shown = cards({
      reports: [
        { strategy: "Collars-001", report: report(), madeAt: at(2) },
        {
          strategy: "SmaStrike-002",
          report: report({ summary: "空仓观望", metrics: [] }),
          madeAt: at(1),
        },
      ],
    });
    expect(shown.map((c) => [c.name, c.label, c.state.word, c.summary])).toEqual([
      ["均线卖方", null, "运行中", "空仓观望"],
      ["领口报价", "数据源", "运行中", "BTC 领口期权 3 组"],
    ]);
    expect(shown[1].metrics.map((m) => m.figure.name)).toEqual([
      "隐含波动率",
      "最优成本",
      "下次读取",
    ]);
    expect(shown[0].metrics).toEqual([]);
  });

  test("draws a figure's trend from the readings kept of it, oldest first, and none for a time", () => {
    const history: History[] = [
      {
        strategy: "Collars-001",
        days: TREND_DAYS,
        samples: [sample(30, 0.48, 118), sample(20, 0.5), sample(10, 0.52, 120.5)],
      },
      // Another's readings, and another window's, are not this card's.
      { strategy: "SmaStrike-002", days: TREND_DAYS, samples: [sample(5, 0.9, 1)] },
      { strategy: "Collars-001", days: 30, samples: [sample(9000, 0.1, 1)] },
    ];
    const [, source] = cards({
      reports: [{ strategy: "Collars-001", report: report(), madeAt: at(10) }],
      history,
    });
    expect(source.metrics.map((m) => m.trend?.values ?? null)).toEqual([
      [0.48, 0.5, 0.52],
      [118, 120.5],
      null,
    ]);
    expect(source.metrics[1].trend?.at).toEqual([at(30), at(10)]);
    expect(trendLabel("隐含波动率", TREND_DAYS)).toBe("隐含波动率，近 7 天");
  });

  test("draws no trend from a single reading, and none before the first report", () => {
    const history = [{ strategy: "Collars-001", days: TREND_DAYS, samples: [sample(10, 0.52)] }];
    const [, source] = cards({
      reports: [{ strategy: "Collars-001", report: report(), madeAt: at(10) }],
      history,
    });
    expect(source.metrics.map((m) => m.trend)).toEqual([null, null, null]);
    const [strategy, silent] = cards({ history });
    expect([strategy.summary, silent.summary, silent.metrics]).toEqual([null, null, []]);
    expect(trendOf([], "隐含波动率")).toEqual({ values: [], at: [] });
  });

  test("tells apart the axis ticks of a figure that moves little, and keeps a wide one short", () => {
    const narrow = [108_228, 108_234];
    expect([108_228, 108_230, 108_232, 108_234].map((v) => tickText(v, narrow))).toEqual([
      "108.228K",
      "108.23K",
      "108.232K",
      "108.234K",
    ]);
    const wide = [90_000, 120_000];
    expect([90_000, 105_000, 120_000].map((v) => tickText(v, wide))).toEqual([
      "90K",
      "105K",
      "120K",
    ]);
    expect(tickText(2_500_000, [1_000_000, 4_000_000])).toBe("2.5M");
    expect(tickText(0.5, [0.5, 0.5])).toBe("0.5");
  });

  test("shows only the summary of a report in a format this console does not know", () => {
    const [, source] = cards({
      reports: [
        {
          strategy: "Collars-001",
          report: { ...report(), version: 9 } as unknown as Report,
          madeAt: at(1),
        },
      ],
    });
    expect([source.summary, source.metrics]).toEqual(["BTC 领口期权 3 组", []]);
  });

  test("with nothing enabled the page says so", () => {
    expect(defaultCards({ rows: [], maxAge: {}, history: [], now: NOW })).toEqual([]);
    expect(NO_CARDS).toBe("还没有启用的策略或数据源");
  });
});

describe("opening the dashboard", () => {
  test("asks a data source to read again only when its reading is older than its manifest allows", () => {
    const stale = { source: true, madeAt: at(2) };
    expect(needsRefresh(stale, 60, NOW)).toBe(true);
    expect(needsRefresh(stale, 300, NOW)).toBe(false);
    expect(needsRefresh({ source: true, madeAt: null }, 60, NOW)).toBe(true);
    // A source that only reads on its schedule, and a strategy, are never asked by a look.
    expect(needsRefresh(stale, undefined, NOW)).toBe(false);
    expect(needsRefresh({ source: false, madeAt: at(600) }, 60, NOW)).toBe(false);

    const shown = cards({
      reports: [
        { strategy: "Collars-001", report: report(), madeAt: at(2) },
        { strategy: "SmaStrike-002", report: report(), madeAt: at(600) },
      ],
      maxAge: { "Collars-001": 60, "SmaStrike-002": 60 },
    });
    expect(shown.map((c) => [c.name, c.stale])).toEqual([
      ["均线卖方", false],
      ["领口报价", true],
    ]);
  });

  test("marks the previous reading 更新中 while the source reads, then says whose word it is", () => {
    const card = { source: true, madeAt: at(2) };
    expect(freshness("asking", card, NOW)).toEqual({ text: "更新中" });
    expect(freshness("idle", card, NOW)).toEqual({ text: "数据源自报 2 分钟前" });
    expect(freshness("idle", { source: false, madeAt: at(2) }, NOW)).toEqual({
      text: "策略自报 2 分钟前",
    });
    expect(freshness("idle", { source: true, madeAt: null }, NOW)).toEqual({ text: "数据源自报" });
    expect(freshness("unanswered", card, NOW)).toEqual({ text: "数据源暂未回应" });
    expect(freshness("failed", card, NOW)).toEqual({ text: "未能发出刷新请求", bad: true });
  });
});

describe("a card an agent proposed, once a human shows it", () => {
  const VECTORS = JSON.parse(
    readFileSync(new URL("../../../contracts/vectors/card.json", import.meta.url), "utf8"),
  ) as { valid: { name: string; card: DashboardCard }[] };
  const card = (name: string) => VECTORS.valid.find((v) => v.name === name)!.card;
  const said = report({
    metrics: [
      { name: "最高年化", value: 0.228, kind: "percent" },
      { name: "现货", value: 3, kind: "amount", unit: "BTC" },
      { name: "期权", value: 1, kind: "amount", unit: "BTC" },
    ],
    pnl: [{ name: "账户权益", value: 10_500, kind: "amount", unit: "USDT" }],
    positions: [
      { instrument: "BTC-USD-270326-90000-P", side: "long", size: { value: 2, kind: "count" } },
    ],
    details: [{ format: "plain", text: "只做当周" }],
  });
  const kept = (days: number, name: string, values: number[]): History => ({
    strategy: "Collars-001",
    days,
    samples: values.map((value, i) => ({
      at: at((values.length - i) * 60),
      figures: [{ name, value, kind: "amount" }],
    })),
  });

  test("named figures show their latest values, and one the report lacks says 没有这个数据", () => {
    expect(drawCard(card("named figures"), said, [])).toEqual({
      kind: "figures",
      rows: [
        { name: "最高年化", figure: { name: "最高年化", value: 0.228, kind: "percent" } },
        { name: "可做组合", figure: null },
      ],
    });
    expect(MISSING).toBe("没有这个数据");
  });

  test("a line and a sparkline draw the metric over the card's own days, from metrics or profit", () => {
    const history = [kept(30, "账户权益", [10_000, 10_200, 10_500]), kept(7, "账户权益", [1, 2])];
    expect(drawCard(card("a line over 30 days"), said, history)).toEqual({
      kind: "line",
      metric: {
        name: "账户权益",
        figure: { name: "账户权益", value: 10_500, kind: "amount", unit: "USDT" },
      },
      days: 30,
      trend: { values: [10_000, 10_200, 10_500], at: [at(180), at(120), at(60)] },
    });
    // No reading kept for that window yet: the latest value still shows.
    expect(drawCard(card("a sparkline over a day"), said, history)).toMatchObject({
      kind: "sparkline",
      days: 1,
      metric: { figure: { value: 0.228 } },
      trend: { values: [] },
    });
    expect(drawCard(card("a line over 90 days"), report(), history)).toMatchObject({
      metric: { name: "账户权益", figure: null },
    });
  });

  test("a donut shares out the named figures the report carries above zero", () => {
    const d = drawCard(card("a donut of two"), said, []);
    expect(d).toMatchObject({ kind: "donut", rows: [{ name: "现货" }, { name: "期权" }] });
    expect(d.kind === "donut" && donutShares(d.rows).map((f) => [f.name, f.value])).toEqual([
      ["现货", 3],
      ["期权", 1],
    ]);
    const lacking = drawCard(card("a donut of two"), report({ metrics: [said.metrics![1]] }), []);
    expect(lacking.kind === "donut" && lacking.rows.map((r) => r.figure?.name ?? null)).toEqual([
      "现货",
      null,
    ]);
    expect(
      donutShares([{ name: "亏损", figure: { name: "亏损", value: -2, kind: "amount" } }]),
    ).toEqual([]);
  });

  test("positions and details are the report's own, and missing before any report", () => {
    expect(drawCard(card("positions"), said, [])).toEqual({
      kind: "positions",
      positions: said.positions,
    });
    expect(drawCard(card("positions"), report(), [])).toEqual({ kind: "positions", positions: [] });
    expect(drawCard(card("positions"), null, [])).toEqual({ kind: "positions", positions: null });
    expect(drawCard(card("details"), said, [])).toEqual({ kind: "details", details: said.details });
    expect(drawCard(card("details"), report(), [])).toEqual({ kind: "details", details: null });
    expect(drawCard(card("named figures"), null, [])).toMatchObject({
      rows: [{ figure: null }, { figure: null }],
    });
  });

  test("a proposed card is listed under 待确认的卡片 with what it would draw and who proposed it", () => {
    const stored = {
      card: card("a line over 30 days"),
      sourceName: "领口报价",
      submittedBy: "agent-7",
      agentName: "research-agent",
      createdAt: at(5),
    };
    expect(PROPOSED_TITLE).toBe("待确认的卡片");
    expect(proposedLine(stored)).toEqual({
      id: "collars-apr",
      title: "领口组合年化",
      view: "折线图",
      source: "领口报价",
      by: "research-agent",
    });
    expect(proposedLine({ ...stored, agentName: null }).by).toBe("agent-7");
    expect(VIEW_WORD).toEqual({
      figures: "数值",
      line: "折线图",
      sparkline: "趋势线",
      donut: "占比图",
      positions: "持仓",
      details: "说明",
    });
  });
});

describe("where the dashboard sits", () => {
  test("is a section of its own, second in the sidebar and on a phone's bar", () => {
    expect(NAV.map(([to, label]) => [to, label]).slice(0, 3)).toEqual([
      ["/", "运行"],
      ["/dashboard", "看板"],
      ["/approvals", "审批"],
    ]);
    expect(TABS.map(([to, label]) => [to, label])).toEqual([
      ["/", "运行"],
      ["/dashboard", "看板"],
      ["/approvals", "审批"],
      ["/me", "我"],
    ]);
    expect(UNDER_ME.map(([to]) => to)).toEqual(["/strategies", "/keys", "/agents", "/passkey"]);
    expect(sectionOf("/dashboard")).toBe("/dashboard");
    expect(titleOf("/dashboard")).toBe("看板");
  });

  test("is in the shell the service worker draws while the server wakes, in both navigations", () => {
    const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
    const drawn = (cls: string, close: string) => {
      const html = sw.slice(sw.indexOf(`class="${cls}"`));
      return [...html.slice(0, html.indexOf(close)).matchAll(/data-to="([^"]+)">([^<]+)</g)].map(
        (m) => [m[1], m[2]],
      );
    };
    expect(drawn("nav", "</nav>")).toEqual(NAV.map(([to, label]) => [to, label]));
    expect(drawn("bottom", "</div>")).toEqual(TABS.map(([to, label]) => [to, label]));
  });
});
