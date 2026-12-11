// The run board (#72): how each live strategy is doing, put together from what the databases
// hold, and what on it waits for the human.
import { describe, expect, test } from "vite-plus/test";
import { capped, RAIL_CAP } from "@/components/rail-list";
import { sectionOf, tabOf } from "@/components/shell";
import {
  beatText,
  btc,
  change,
  fullest,
  needs,
  instrumentName,
  shortInstrument,
  publishSecsOf,
  RECEIPT_WORD,
  receiptStatus,
  runBoard,
  readKeyText,
  runState,
  signedBtc,
  type AccountRow,
  type LiveStrategy,
} from "@/lib/run-board";
import { refusalText } from "@/lib/refusal";
import { titleOf } from "@/lib/titles";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const LIMITS = { maxOrdersPerDay: 5, maxOpenContracts: "10" };

const live = (id: string, over: Partial<LiveStrategy> = {}): LiveStrategy => ({
  id,
  running: true,
  waiting: null,
  waitingForKeys: false,
  readKeys: { slots: 1, inUse: 1 },
  limits: LIMITS,
  publishSecs: 60,
  ...over,
});

const account = (
  strategy: string,
  secsAgo: number,
  over: Partial<AccountRow> = {},
): AccountRow => ({
  strategy,
  ts: new Date(NOW - secsAgo * 1000).toISOString(),
  equity: "100",
  marginRatio: "0.1",
  positions: [],
  ...over,
});

describe("the run board", () => {
  test("puts the halted, the reducing and the silent first, then the rest by name", () => {
    const board = runBoard({
      strategies: [live("d"), live("c"), live("b"), live("a")],
      accounts: [account("a", 10), account("b", 10), account("c", 121), account("d", 10)],
      tightened: [
        { strategy: "b", state: "REDUCING", reason: "margin" },
        { strategy: "d", state: "HALTED", reason: "reconciliation" },
      ],
      ordersToday: {},
      now: NOW,
    });
    expect(board.rows.map((r) => r.id)).toEqual(["d", "b", "c", "a"]);
    expect(board.rows.map((r) => runState(r).word)).toEqual([
      "已停止交易",
      "只减仓",
      "心跳中断",
      "运行中",
    ]);
    expect(board.figures).toMatchObject({ running: 3, total: 4, notActive: 2, equity: 400 });
  });

  test("a version's read keys: bound, missing some, or none to read", () => {
    expect(readKeyText({ slots: 2, inUse: 2 })).toEqual({ text: "已绑定", missing: false });
    expect(readKeyText({ slots: 2, inUse: 1 })).toEqual({ text: "缺 1 个", missing: true });
    expect(readKeyText({ slots: 0, inUse: 0 })).toEqual({ text: "—", missing: false });
  });

  test("a host is silent after two publish intervals without a word", () => {
    const at = (secs: number) =>
      runBoard({
        strategies: [live("a")],
        accounts: [account("a", secs)],
        tightened: [],
        ordersToday: {},
        now: NOW,
      }).rows[0].heartbeat;
    expect(at(120)).toEqual({ ageSecs: 120, lost: false, reported: true });
    expect(at(121)).toEqual({ ageSecs: 121, lost: true, reported: true });
    expect(beatText(at(121))).toBe("2 分钟前");
  });

  test("the global state holds every strategy and is not counted twice as a need", () => {
    const board = runBoard({
      strategies: [live("a"), live("b")],
      accounts: [account("a", 1), account("b", 1)],
      tightened: [
        { strategy: "*", state: "HALTED", reason: "kill switch" },
        { strategy: "a", state: "REDUCING", reason: "margin" },
      ],
      ordersToday: {},
      now: NOW,
    });
    expect(board.rows.map((r) => r.trading)).toEqual(["HALTED", "HALTED"]);
    expect(board.figures.notActive).toBe(2);
    expect(needs(board, { orders: [], versions: 0 }).map((n) => n.title)).toEqual([
      "全部策略已停止交易 · kill switch",
    ]);
  });

  test("counts today's opens and the contracts held against the version's limits", () => {
    const board = runBoard({
      strategies: [live("a")],
      accounts: [
        account("a", 1, {
          positions: [
            { instrument: "BTC", contracts: "-6" },
            { instrument: "ETH", contracts: "2" },
          ],
        }),
      ],
      tightened: [],
      ordersToday: { a: 2 },
      now: NOW,
    });
    const r = board.rows[0];
    expect(r.contracts).toBe(8);
    expect(r.usage).toEqual([
      { label: "今日开单", used: 2, cap: 5, near: false },
      { label: "持仓张数", used: 8, cap: 10, near: true },
    ]);
    expect(fullest(r.usage)?.label).toBe("持仓张数");
  });

  test("a strategy that does not run shows why, and has no heartbeat to lose", () => {
    const board = runBoard({
      strategies: [live("a", { running: false, waiting: "等待密钥" })],
      accounts: [account("a", 9999)],
      tightened: [],
      ordersToday: {},
      now: NOW,
    });
    expect(board.rows[0].heartbeat).toEqual({ ageSecs: null, lost: false, reported: false });
    expect(runState(board.rows[0]).word).toBe("等待密钥");
    expect(board.figures.running).toBe(0);
  });

  test("a running strategy whose host never reported is not counted as running", () => {
    const board = runBoard({
      strategies: [live("a"), live("b")],
      accounts: [account("b", 1)],
      tightened: [],
      ordersToday: {},
      now: NOW,
    });
    const a = board.rows.find((r) => r.id === "a")!;
    expect(runState(a)).toEqual({ tone: "warning", word: "未上报" });
    expect(board.figures.running).toBe(1);
  });

  test("equity is shown in BTC to 4 decimals", () => {
    expect(btc("1000.5")).toBe("1,000.5000 BTC");
    expect(btc(0.12345)).toBe("0.1235 BTC");
    expect(btc(null)).toBe("—");
  });

  test("today's change is equity now less the first sample since midnight; losses first", () => {
    const board = runBoard({
      strategies: [live("a"), live("b"), live("c")],
      accounts: [
        account("a", 10, { equity: "1.5" }),
        account("b", 10, { equity: "0.9" }),
        account("c", 10, { equity: "2" }),
      ],
      tightened: [],
      ordersToday: {},
      opening: { a: "1", b: "1" },
      trend: [
        { strategy: "a", equity: "0.8" },
        { strategy: "a", equity: "1.5" },
      ],
      now: NOW,
    });
    // b lost today, a gained, c has no sample since midnight.
    expect(board.rows.map((r) => [r.id, r.today])).toEqual([
      ["b", -0.09999999999999998],
      ["a", 0.5],
      ["c", null],
    ]);
    expect(board.figures.today).toBeCloseTo(0.4);
    expect(board.rows.find((r) => r.id === "a")?.trend).toEqual([0.8, 1.5]);
    expect(board.rows.find((r) => r.id === "c")?.trend).toEqual([]);
  });

  test("a change is signed, in BTC to 4 decimals", () => {
    expect(change("1.5", "1")).toBe(0.5);
    expect(change(null, "1")).toBeNull();
    expect(change("1", undefined)).toBeNull();
    expect(signedBtc(0.5)).toBe("+0.5000 BTC");
    expect(signedBtc(-0.00004)).toBe("-0.0000 BTC");
    expect(signedBtc(0)).toBe("0.0000 BTC");
    expect(signedBtc(null)).toBe("—");
  });

  test("lists what waits for the human: states, silent hosts, orders, then versions", () => {
    const board = runBoard({
      strategies: [live("a"), live("b"), live("c", { running: false, waitingForKeys: true })],
      accounts: [account("b", 500)],
      tightened: [{ strategy: "a", state: "REDUCING", reason: "margin" }],
      ordersToday: {},
      now: NOW,
    });
    const list = needs(board, {
      orders: [{ id: "x", title: "买入 1 张", at: "2026-12-11T11:59:00Z" }],
      versions: 2,
    });
    expect(list.map((n) => [n.title, n.to.kind])).toEqual([
      ["a 只减仓 · margin", "strategies"],
      ["b 心跳中断", "run"],
      ["c 等待录入密钥", "keys"],
      ["买入 1 张", "approve"],
      ["2 个策略版本待审核", "approvals"],
    ]);
  });

  test("reads the publish interval from the risk file", () => {
    expect(publishSecsOf("sample_interval_secs: 60\n")).toBe(60);
    expect(publishSecsOf("sample_interval_secs: soon\n")).toBeNull();
    expect(publishSecsOf(": not yaml :")).toBeNull();
    expect(publishSecsOf(null)).toBeNull();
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
  test("drops the venue and the underlying every strategy here shares", () => {
    expect(shortInstrument("BTC-USD-261225-90000-P.OKX")).toBe("261225-90000-P");
    expect(shortInstrument("BTC-USD-PERP")).toBe("PERP");
  });
});

describe("why the signer refused an order, in Chinese", () => {
  test("names a known reason with its figures", () => {
    expect(refusalText("buy at 0.0163 is too far above the mark 0.0150")).toEqual({
      text: "买价 0.0163 高于标记价 0.0150 太多",
    });
    expect(refusalText("size 7 exceeds 5")).toEqual({ text: "数量 7 超过上限 5" });
    expect(refusalText("expired")).toEqual({ text: "已过期" });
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
    expect(titleOf("/")).toBe("运行 · Sunshine");
    expect(titleOf("/approvals")).toBe("审批 · Sunshine");
    expect(titleOf("/run/a")).toBe("策略运行 · Sunshine");
  });
  test("a phone's bar has 运行, 审批 and 我; every other section is under 我", () => {
    expect(tabOf("/")).toBe("/");
    expect(tabOf("/run/a/orders")).toBe("/");
    expect(tabOf("/approve/abc")).toBe("/approvals");
    expect(tabOf("/manifest/abc")).toBe("/approvals");
    for (const path of ["/me", "/strategies", "/keys", "/keys/a", "/agents", "/passkey"])
      expect(tabOf(path)).toBe("/me");
    expect(titleOf("/me")).toBe("我 · Sunshine");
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

describe("receiptStatus (#72)", () => {
  // As the signer's receipt names it: shortCode, the id in base58, 8 characters (from the
  // rehearsal's receipt).
  const request = "5tkNmT8f";

  test("a close let through under a close request shows as let through", () => {
    const status = receiptStatus("accepted", `close request ${request}`);
    expect(status).toBe("let_through");
    expect(RECEIPT_WORD[status]).toBe("平仓请求放行");
  });

  test("any other receipt keeps its status", () => {
    expect(receiptStatus("accepted", null)).toBe("accepted");
    expect(receiptStatus("accepted", "close request not-a-code")).toBe("accepted");
    expect(receiptStatus("accepted", `close request ${"ab".repeat(32)}`)).toBe("accepted");
    expect(receiptStatus("rejected", `close request ${request}`)).toBe("rejected");
    expect(receiptStatus("sent", null)).toBe("sent");
  });
});
