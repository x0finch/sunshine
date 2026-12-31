// Records as the back end hands them to the console, each whole, with what a test says of it changed.
import type {
  KeyRecord,
  OrderRecord,
  StrategyRecord,
  VersionRecord,
} from "@sunshine/shared/records";
import type { Board } from "@sunshine/shared/views";

export const strategy = (change: Partial<StrategyRecord> = {}): StrategyRecord => ({
  ...{ id: "trader", name: "试单", kind: "code", trades: true, state: "on", opens: "open" },
  ...{ version: "v1", params: {}, report: {}, overview: [], keys: {}, funds: null },
  ...{ trouble: "", health: "well", updatedAt: "2026-12-30T08:00:00.000Z" },
  ...change,
});

export const order = (id: string, state: string): OrderRecord => ({
  ...{ id, strategy: "trader", version: "v1", kind: "open", state, why: "测试", hash: "" },
  ...{ createdAt: "2026-12-30T08:00:00.000Z", note: "", fill: "", windowEnds: null },
  shown: {
    ...{ id, capability: "okx", key: "key-1", account: "主账户", strategy: "试单" },
    ...{ position: "", estimate: [], expiresAt: "2026-12-30T08:10:00.000Z" },
    request: { method: "POST", url: "https://www.okx.com/api/v5/trade/order", body: "{}" },
  },
});

export const version = (change: Partial<VersionRecord> = {}): VersionRecord & { type: string } => ({
  ...{ id: "v2", package: "trader", name: "试单", n: 2, release: null, state: "submitted" },
  draft: { of: 1, nth: 1 },
  ...{ hash: "", author: "agent", base: "v1", note: "", createdAt: "2026-12-30T08:00:00.000Z" },
  ...{ blocked: "", display: false, dropped: [], result: null, type: "code" },
  ...change,
});

export const key = (change: Partial<KeyRecord> = {}): KeyRecord => ({
  ...{ id: "key-1", state: "usable", name: "主力", capability: "okx", secret: "trade" },
  ...{ signing: "manual", account: "5550001234", accountName: "", label: "", reason: "" },
  use: null,
  ...change,
});

export const board = (change: Partial<Board> = {}): Board => ({
  link: { state: "online", lastSeen: "2026-12-30T08:00:00.000Z" },
  engine: { stop: "normal", sealKey: "", version: "1" },
  ...{ knowsOwner: true, strategies: [], orders: [], signed: [], stopping: false, versions: [] },
  ...change,
});
