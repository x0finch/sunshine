// The run board: how each live strategy is doing, put together from what the databases
// hold, and what on it waits for the human.
import { describe, expect, test } from "vite-plus/test";
import { capped, RAIL_CAP } from "@/components/rail-list";
import { sectionOf, tabOf } from "@/components/shell";
import {
  beatText,
  heldContracts,
  needs,
  instrumentName,
  reportedPositions,
  runBoard,
  runState,
  type LiveStrategy,
  type ReportRow,
} from "@/lib/run-board";
import type { Report } from "@sunshine/signer/contracts";
import { refusalText } from "@/lib/refusal";
import { stamp } from "@/lib/run-history";
import { titleOf } from "@/lib/titles";

const NOW = Date.parse("2026-12-11T12:00:00Z");

const live = (id: string, over: Partial<LiveStrategy> = {}): LiveStrategy => ({
  id,
  lifecycle: { state: "running" },
  beatSecs: 60,
  ...over,
});

const account = (strategy: string, secsAgo: number, over: Partial<ReportRow> = {}): ReportRow => ({
  strategy,
  report: null,
  madeAt: null,
  beatAt: new Date(NOW - secsAgo * 1000).toISOString(),
  ...over,
});

const HOLDING: Report = {
  version: 1,
  summary: "持有 200 张 58000 看涨空单，剩 11 天到期",
  state: "持仓中",
  next_at: "2026-12-15T09:00:00Z",
  positions: [
    {
      instrument: "BTC-USD-261225-58000-C",
      side: "short",
      size: { value: 200, kind: "count", unit: "张" },
    },
    { instrument: "BTC-USD-261225-40000-P", side: "long", size: { value: 2, kind: "count" } },
  ],
};

describe("the run board", () => {
  test("puts the silent first, then the rest by name", () => {
    const board = runBoard({
      strategies: [live("d"), live("c"), live("b"), live("a")],
      reports: [account("a", 10), account("b", 10), account("c", 121), account("d", 10)],
      now: NOW,
    });
    expect(board.rows.map((r) => r.id)).toEqual(["c", "a", "b", "d"]);
    expect(board.rows.map((r) => r.heartbeat.lost)).toEqual([true, false, false, false]);
    // The state is the supervisor's: it restarts a silent one itself (test_lifecycle.py).
    expect(board.figures).toEqual({ running: 4, total: 4, lost: 1 });
  });

  test("calls each strategy by its name, in its row and in what needs you", () => {
    const board = runBoard({
      strategies: [
        live("SmaStrike-001", { name: "30 日均线卖期权" }),
        live("Grid-002", { name: "网格" }),
        live("Plain-003"),
      ],
      reports: [account("SmaStrike-001", 500), account("Grid-002", 1), account("Plain-003", 1)],
      now: NOW,
    });
    expect(board.rows.map((r) => r.name)).toEqual(["30 日均线卖期权", "Plain-003", "网格"]);
    expect(needs(board, { orders: [], versions: 0 }).map((n) => n.title)).toEqual([
      "30 日均线卖期权 心跳中断",
    ]);
  });

  test("a warden is silent after two heartbeat intervals without a beat", () => {
    const at = (secs: number) =>
      runBoard({
        strategies: [live("a")],
        reports: [account("a", secs)],
        now: NOW,
      }).rows[0].heartbeat;
    expect(at(120)).toEqual({ ageSecs: 120, lost: false, reported: true });
    expect(at(121)).toEqual({ ageSecs: 121, lost: true, reported: true });
    expect(beatText(at(121))).toBe("2 分钟前");
  });

  test("shows each strategy's own report, and counts what it says it holds", () => {
    const board = runBoard({
      strategies: [live("a"), live("b")],
      reports: [account("a", 1, { report: HOLDING, madeAt: "2026-12-11T11:00:00Z" })],
      now: NOW,
    });
    const [a, b] = board.rows;
    expect([a.report?.state, a.report?.next_at, a.madeAt]).toEqual([
      "持仓中",
      "2026-12-15T09:00:00Z",
      "2026-12-11T11:00:00Z",
    ]);
    expect(b.report).toBeNull();
    expect(heldContracts(HOLDING)).toBe(202);
    expect(heldContracts(null)).toBe(0);
    // As the approval page counts a position the order moves: a short is negative.
    expect(reportedPositions(HOLDING)).toEqual([
      { instrument: "BTC-USD-261225-58000-C", contracts: "-200" },
      { instrument: "BTC-USD-261225-40000-P", contracts: "2" },
    ]);
  });

  test("a strategy that does not run shows its stored state, and has no heartbeat to lose", () => {
    const board = runBoard({
      strategies: [live("a", { lifecycle: { state: "off" } })],
      reports: [account("a", 9999)],
      now: NOW,
    });
    expect(board.rows[0].heartbeat).toEqual({ ageSecs: null, lost: false, reported: false });
    expect(runState(board.rows[0])).toEqual({ tone: "neutral", word: "已下线" });
    expect(board.figures.running).toBe(0);
  });

  test("shows the state the supervisor stored, restarting with when it restarts", () => {
    const board = runBoard({
      strategies: [
        live("a", { lifecycle: { state: "restarting", restartAt: "2026-12-11T12:00:05Z" } }),
        live("b", { lifecycle: { state: "starting" } }),
        live("c"),
      ],
      reports: [account("c", 1)],
      now: NOW,
    });
    expect(board.rows.map((r) => [r.id, runState(r)])).toEqual([
      // On the console's wall clock, to the second.
      ["a", { tone: "warning", word: `重启中：${stamp("2026-12-11T12:00:05Z").slice(6)} 重启` }],
      // In motion, in the same colour the strategies page gives it.
      ["b", { tone: "info", word: "启动中" }],
      ["c", { tone: "success", word: "运行中" }],
    ]);
    expect(board.figures.running).toBe(1);
  });

  test("counts only the current run's heartbeat, and calls it lost only while running", () => {
    const board = runBoard({
      strategies: [
        // Started again after a minute off: the last beat is the previous run's.
        live("a", { lifecycle: { state: "starting", since: "2026-12-11T11:59:00Z" } }),
        live("b", { lifecycle: { state: "restarting", restartAt: "2026-12-11T12:00:05Z" } }),
        live("c"),
      ],
      reports: [account("a", 500), account("b", 500), account("c", 500)],
      now: NOW,
    });
    expect(board.rows.map((r) => [r.id, r.heartbeat.ageSecs, r.heartbeat.lost])).toEqual([
      ["c", 500, true],
      ["a", null, false],
      ["b", null, false],
    ]);
    expect(board.figures.lost).toBe(1);
    expect(needs(board, { orders: [], versions: 0 }).map((n) => n.title)).toEqual(["c 心跳中断"]);
  });

  test("lists what waits for the human: silent hosts, orders, then versions", () => {
    const board = runBoard({
      strategies: [live("a"), live("b")],
      reports: [account("a", 1), account("b", 500)],
      now: NOW,
    });
    const list = needs(board, {
      orders: [{ id: "x", title: "买入 1 张", at: "2026-12-11T11:59:00Z" }],
      versions: 2,
    });
    expect(list.map((n) => [n.title, n.to.kind])).toEqual([
      ["b 心跳中断", "run"],
      ["买入 1 张", "approve"],
      ["2 个策略版本待审核", "approvals"],
    ]);
  });
});

describe("an instrument as the console shows it", () => {
  test("drops the venue suffix the positions carry, so positions and orders read the same", () => {
    expect(instrumentName("BTC-USD-261225-90000-P.OKX")).toBe("BTC-USD-261225-90000-P");
    expect(instrumentName("BTC-USD-261225-90000-P")).toBe("BTC-USD-261225-90000-P");
    expect(instrumentName("BTC-USD-PERP")).toBe("BTC-USD-PERP");
  });
});

describe("an instrument in a narrow place (#72)", () => {
  test("keeps the underlying, which no two strategies need share", () => {
    expect(instrumentName("ETH-USDT-SWAP.OKX")).toBe("ETH-USDT-SWAP");
    expect(instrumentName("BTC-USDT.OKX")).toBe("BTC-USDT");
  });
});

describe("why the signer refused an order, in Chinese", () => {
  test("names a known reason with its figures", () => {
    expect(
      refusalText("closes of 4 would pass the 3 the venue holds in BTC-USD-261225-90000-P"),
    ).toEqual({ text: "平仓数量超过持仓" });
    expect(refusalText("the venue did not say its position in BTC-USD-261225-90000-P")).toEqual({
      text: "交易所未返回 BTC-USD-261225-90000-P 的持仓",
    });
    expect(refusalText("expired")).toEqual({ text: "已过期" });
  });
  test("names the same reasons as the signer now writes them, in Chinese", () => {
    expect(refusalText("平仓单合计 4 张，超过交易所的 BTC-USD-261225-90000-P 持仓 3 张")).toEqual({
      text: "平仓数量超过持仓",
    });
    expect(refusalText("平仓单必须减仓：交易所的 BTC-USD-261225-90000-P 持仓是 0")).toEqual({
      text: "不是减仓",
    });
    expect(refusalText("交易所未返回 BTC-USD-261225-90000-P 的持仓")).toEqual({
      text: "交易所未返回 BTC-USD-261225-90000-P 的持仓",
    });
    expect(refusalText("签名机只减仓中：签名机本地存储丢失")).toEqual({ text: "签名机只减仓中" });
    expect(refusalText("已过期")).toEqual({ text: "已过期" });
    expect(refusalText("策略 SmaStrike-001 未启用")).toEqual({
      text: "签名机拒绝",
      original: "策略 SmaStrike-001 未启用",
    });
  });
  test("keeps an unknown reason's own words for a tooltip, never shows English", () => {
    expect(refusalText("something new")).toEqual({ text: "签名机拒绝", original: "something new" });
    expect(refusalText(null)).toEqual({ text: "—" });
  });
});

describe("where the run board sits", () => {
  test("is the home page; approvals have their own page", () => {
    expect(sectionOf("/")).toBe("/");
    expect(sectionOf("/run/a")).toBe("/");
    expect(sectionOf("/approvals")).toBe("/approvals");
    expect(sectionOf("/approve/abc")).toBe("/approvals");
    expect(sectionOf("/manifest/abc")).toBe("/approvals");
    expect(titleOf("/")).toBe("运行");
    expect(titleOf("/approvals")).toBe("审批");
    expect(titleOf("/run/a")).toBe("策略运行");
  });
  test("a phone's bar has 运行, 看板, 审批 and 我; every other section is under 我", () => {
    expect(tabOf("/")).toBe("/");
    expect(tabOf("/dashboard")).toBe("/dashboard");
    expect(tabOf("/run/a/orders")).toBe("/");
    expect(tabOf("/approve/abc")).toBe("/approvals");
    expect(tabOf("/manifest/abc")).toBe("/approvals");
    for (const path of ["/me", "/strategies", "/keys", "/keys/a", "/agents", "/passkey"])
      expect(tabOf(path)).toBe("/me");
    expect(titleOf("/me")).toBe("我");
  });
});

describe("the run board's rail", () => {
  const items = Array.from({ length: 8 }, (_, i) => i);

  test(`shows ${RAIL_CAP} items and counts the rest`, () => {
    expect(capped(items, false)).toEqual({ shown: [0, 1, 2, 3, 4], more: 3 });
    expect(capped(items.slice(0, RAIL_CAP), false)).toEqual({ shown: [0, 1, 2, 3, 4], more: 0 });
  });

  test("shows them all once asked", () => {
    expect(capped(items, true)).toEqual({ shown: items, more: 0 });
  });
});
