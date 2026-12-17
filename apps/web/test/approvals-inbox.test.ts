// The approvals list and the pages it leads to, as a human reads them: what waits, what became
// of what they acted on, and where they go next. The rows are faked; words and order are the
// console's own.
import { describe, expect, test } from "vite-plus/test";
import { enableRow, type EnableRequest } from "@/lib/enable-row";
import { orderItems, versionItems } from "@/lib/inbox";
import type { Lifecycle } from "@/lib/lifecycle";
import { nextWaiting } from "@/lib/next-waiting";
import { orderActivity, orderStage, orderWord, versionStage, versionWord } from "@/lib/story";
import { AGENT, hashOf, remote, source } from "./helpers/agent-reads.ts";

const NOW = Date.parse("2026-12-14T10:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const NAME = "30 日均线卖期权";

const versions = [1, 2, 3].map((n) => remote({ title: NAME, description: `v${n}` }));
const asked = (n: number, over: Partial<EnableRequest> = {}): EnableRequest => ({
  strategy: versions[0]!.id,
  manifest: hashOf(versions[n - 1]),
  body: versions[n - 1]!,
  requestedBy: AGENT,
  agentName: "claude",
  requestedAt: ago((4 - n) * 3_600_000),
  approvedManifest: null,
  latest: n === 3,
  version: n,
  newest: { manifest: hashOf(versions[2]), version: 3 },
  name: NAME,
  live: false,
  rejected: false,
  state: { state: "draft" },
  running: false,
  ...over,
});

const order = (nonce: number) => ({
  id: String(nonce).padStart(64, "0").replace(/^0/, "a"),
  submittedAt: ago(60_000),
  body: {
    strategy: versions[0]!.id,
    nonce,
    env: "live",
    expires_at: ago(-3_600_000),
    action: {
      kind: "open",
      order: { side: "sell", size: "12", instrument: "BTC-USD-261218-92000-P", price: "0.0155" },
    },
  },
});

describe("the strategies tab", () => {
  test("shows the newest version waiting and the versions it closed below, by name and number", () => {
    const { waiting, history } = versionItems([asked(3), asked(2), asked(1)], new Map(), NOW);
    expect(waiting.map((i) => [i.index, i.title, i.line, i.unread])).toEqual([
      ["v3", NAME, "claude 提交了新版本", true],
    ]);
    expect(history.map((i) => [i.index, i.line])).toEqual([
      ["v2", "已被 v3 取代"],
      ["v1", "已被 v2 取代"],
    ]);
  });

  test("keeps an approval among the things to do only while it can still be undone", () => {
    const signed = (decision: { status: string; hold_ends?: string; detail?: string } | null) =>
      asked(3, { approval: { decision } });
    const holding = signed({ status: "held", hold_ends: new Date(NOW + 7_000).toISOString() });
    expect(versionItems([holding], new Map(), NOW).waiting.map((i) => i.line)).toEqual([
      "你已批准，7 秒内可撤销",
    ]);
    for (const [decision, line] of [
      [{ status: "held", hold_ends: new Date(NOW - 1_000).toISOString() }, "已批准"],
      [{ status: "applied" }, "已批准"],
      [null, "已批准"],
      [{ status: "undone" }, "已撤销"],
      [{ status: "refused", detail: "x" }, "签名机拒绝"],
    ] as const) {
      const { waiting, history } = versionItems([signed(decision)], new Map(), NOW);
      expect(waiting).toEqual([]);
      expect(history.map((i) => i.line)).toEqual([line]);
    }
  });

  test("says the process manager refused a data source, which the signing machine never sees", async () => {
    const manifest = source({ title: "领口提示" });
    const request = asked(3, {
      strategy: manifest.id as string,
      manifest: hashOf(manifest),
      body: manifest,
      version: 1,
      name: "领口提示",
      approval: { decision: { status: "refused", detail: "x" } },
    });
    const rows = new Map([[request.manifest, await enableRow(request)]]);
    expect(versionItems([request], rows, NOW).history.map((i) => [i.label, i.line])).toEqual([
      ["数据源", "进程管理器拒绝"],
    ]);
  });

  test("says only how each version's approval went, whatever the strategy does after", () => {
    // v4 waits; v3 was approved and runs; v2 was approved, then v3 replaced it once live;
    // v1 was never decided before v2 came.
    const v4 = asked(3, { version: 4, state: { state: "running" } });
    const v3 = asked(2, {
      version: 3,
      live: true,
      running: true,
      approval: { decision: { status: "applied" } },
      state: { state: "running" },
    });
    const v2 = asked(1, { version: 2, approval: { decision: { status: "applied" } } });
    const v1 = asked(1, { version: 1 });
    const { waiting, history } = versionItems([v4, v3, v2, v1], new Map(), NOW);
    expect(waiting.map((i) => [i.index, i.line])).toEqual([["v4", "claude 提交了新版本"]]);
    expect(history.map((i) => [i.index, i.line])).toEqual([
      ["v3", "已批准"],
      ["v2", "已批准"],
      ["v1", "已被 v2 取代"],
    ]);
  });
});

describe("the orders tab", () => {
  test("names the strategy, not its id, and counts down an approval's hold", () => {
    const waitingOrder = order(7);
    const approved = { ...order(8), approvedAt: ago(3_000), undone: false };
    const { waiting } = orderItems(
      [waitingOrder],
      [approved],
      10,
      [],
      { [versions[0]!.id]: { name: NAME } },
      NOW,
    );
    expect(waiting.map((i) => [i.index, i.title, i.line])).toEqual([
      ["#8", "开仓 卖出 12 张 BTC-USD-261218-92000-P @ 0.0155", `${NAME} 要下单`],
      ["#9", "开仓 卖出 12 张 BTC-USD-261218-92000-P @ 0.0155", "你已批准，7 秒内可撤销"],
    ]);
  });

  test("says only how each order's approval went, not what it did at the venue", () => {
    const over = { ...order(8), approvedAt: ago(30_000), undone: false };
    const undone = { ...order(9), approvedAt: ago(3_000), undone: true };
    const recent = (nonce: number, status: string) => ({
      item: order(nonce).id,
      nonce,
      strategy: versions[0]!.id,
      kind: "open",
      instrument: "BTC-USD-261218-92000-P.OKX",
      side: "sell",
      size: "12",
      price: "0.0155",
      status,
      ts: ago(60_000),
      detail: null,
      fill: status === "filled" ? { size: "12", avg_price: "0.0155" } : null,
      rejected: false,
    });
    const { waiting, history } = orderItems(
      [],
      [over, undone],
      10,
      [
        recent(10, "filled"),
        recent(11, "rejected"),
        recent(12, "expired"),
        { ...recent(13, "expired"), rejected: true },
      ],
      { [versions[0]!.id]: { name: NAME } },
      NOW,
    );
    expect(waiting).toEqual([]);
    expect(history.map((i) => [i.index, i.line])).toEqual([
      ["#9", "已批准"],
      ["#10", "已撤销"],
      ["#11", "已批准"],
      ["#12", "签名机拒绝"],
      ["#13", "已过期"],
      // The human rejected it; the signer, never told, let it expire.
      ["#14", "已拒绝"],
    ]);
  });
});

describe("an order's page", () => {
  const facts = (
    receipts: { status: string; ts: string; fill?: { size: string; avg_price: string } }[],
  ) => ({
    body: order(7).body,
    submittedAt: ago(60_000),
    rejected: null,
    receipts: receipts.map((r) => ({ detail: null, fill: null, ...r })),
    undone: false,
    approved: receipts.length > 0,
    holdSecs: 10,
  });

  test("approved and not yet taken up by the signer, it waits for the signer, not the human", () => {
    const approved = { ...facts([]), approved: true };
    expect(orderWord(orderStage(approved, NOW))).toBe("已批准，等签名机下单");
    expect(orderWord(orderStage(facts([]), NOW))).toBe("等你批准");
  });

  test("tells what became of it, from the request to the fill", () => {
    const filled = facts([
      { status: "accepted", ts: ago(30_000) },
      { status: "sent", ts: ago(20_000) },
      { status: "filled", ts: ago(10_000), fill: { size: "12", avg_price: "0.0155" } },
    ]);
    expect(orderWord(orderStage(filled, NOW))).toBe("已成交 12 张 @ 0.0155");
    expect(orderActivity(filled, NAME).map((a) => `${a.who} ${a.what}`)).toEqual([
      `${NAME} 提交了这张单`,
      "你 用通行密钥批准",
      "签名机 下单到 OKX",
      "OKX 成交 12 张 @ 0.0155",
    ]);
  });

  test("tells of a part fill while the order rests at the venue", () => {
    const working = facts([
      { status: "accepted", ts: ago(30_000) },
      { status: "sent", ts: ago(20_000) },
      { status: "working", ts: ago(10_000), fill: { size: "5", avg_price: "0.0155" } },
    ]);
    expect(orderActivity(working, NAME).at(-1)).toMatchObject({
      who: "OKX",
      what: "部分成交 5 张 @ 0.0155",
    });
  });

  test("a cancel the signer let through was approved by no one and has no hold", () => {
    const cancel = {
      ...facts([{ status: "accepted", ts: ago(1_000) }]),
      body: { ...order(7).body, action: { kind: "cancel", parent: "x" } },
    };
    expect(orderStage(cancel, NOW)).toEqual({ kind: "sending" });
    expect(orderActivity(cancel, NAME).at(-1)).toMatchObject({
      who: "签名机",
      what: "核验通过，撤单无需批准",
    });
  });

  test("can be undone only in its hold", () => {
    expect(orderStage(facts([{ status: "accepted", ts: ago(4_000) }]), NOW)).toEqual({
      kind: "held",
      left: 6,
    });
    expect(orderWord(orderStage(facts([{ status: "accepted", ts: ago(11_000) }]), NOW))).toBe(
      "已批准，等签名机下单",
    );
  });
});

describe("a version's page", () => {
  test("a closed version says which one closed it and offers nothing to do", () => {
    const stage = versionStage(
      {
        hash: hashOf(versions[1]),
        version: 2,
        overtakenBy: { hash: hashOf(versions[2]), version: 3 },
        replaces: null,
        agent: "claude",
        versions: [],
        strategy: {
          approvedManifest: null,
          enabled: false,
          running: false,
          state: { state: "draft" },
        },
        keyNames: null,
        sent: false,
      },
      NOW,
    );
    expect(versionWord(stage)).toBe("已被 v3 取代");
  });
});

describe("a released version's page", () => {
  const released = (state: Lifecycle) =>
    versionStage(
      {
        hash: hashOf(versions[1]),
        version: 2,
        overtakenBy: null,
        replaces: null,
        agent: "claude",
        versions: [],
        strategy: {
          approvedManifest: hashOf(versions[1]),
          enabled: true,
          running: true,
          state,
          registration: {
            action: "enable",
            manifest: hashOf(versions[1]),
            submittedAt: ago(600_000),
            decision: { status: "applied" },
            env: "demo",
          },
        },
        keyNames: null,
        sent: false,
      },
      NOW,
    );

  test("says what the strategy's lifecycle says, not 启动中 for good", () => {
    expect(versionWord(released({ state: "running" }))).toBe("已上线");
    expect(versionWord(released({ state: "starting" }))).toBe("启动中");
    const restarting = released({ state: "restarting", restartAt: ago(-5_000) });
    expect(restarting.kind).toBe("restarting");
    expect(versionWord(restarting)).toMatch(/^重启中：/);
    expect(versionWord(released({ state: "off" }))).toBe("已下线");
  });
});

describe("after acting", () => {
  const requests = [asked(3)];
  test("the next order waits first, then the oldest version; then nothing", () => {
    expect(nextWaiting({ kind: "order", id: order(7).id }, [order(7), order(8)], requests)).toEqual(
      {
        kind: "order",
        id: order(8).id,
      },
    );
    expect(nextWaiting({ kind: "order", id: order(7).id }, [], requests)).toEqual({
      kind: "version",
      hash: hashOf(versions[2]),
    });
    expect(nextWaiting({ kind: "version", hash: hashOf(versions[2]) }, [], requests)).toBeNull();
  });
});
