// The dashboard (看板) as a human meets it: one card for every enabled strategy and data source,
// each drawn from what it last reported of itself and the readings kept of it. A source whose
// reading is older than its manifest allows is read again as the page opens.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import type { Report } from "@sunshine/signer/contracts";
import { NAV, TABS, UNDER_ME, sectionOf } from "@/components/shell";
import {
  NO_CARDS,
  TREND_DAYS,
  defaultCards,
  freshness,
  needsRefresh,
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
