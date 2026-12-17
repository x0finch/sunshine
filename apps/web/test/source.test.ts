// A data source as a human meets it on the console: hosted code that only reads and reports.
// What its review page says of it, what the passkey signs to run it or take it off, and how
// the lists and the run page tell it from a strategy. The databases are the outside world and
// are faked; hashing, wording and what is offered are the console's own.
import { readFileSync } from "node:fs";
import canonicalize from "canonicalize";
import { beforeEach, describe, expect, test } from "vite-plus/test";
import { sourceEnableProblems } from "@sunshine/signer/contracts";
import { menuOf } from "@/lib/commands";
import { enableRow } from "@/lib/enable-row";
import { versionItems } from "@/lib/inbox";
import type { LibraryKey } from "@/lib/library";
import {
  hostsHeading,
  modeOf,
  readAnyManifest,
  readKeyWord,
  readSourceManifest,
  scheduleText,
} from "@/lib/manifest";
import { buildDisable, buildEnable } from "@/lib/registration";
import { nextWord, reportedBy, unanswered } from "@/lib/report";
import { review, type Review } from "@/lib/review";
import { runBoard } from "@/lib/run-board";
import { gatherEnableRequests, gatherReview } from "@/lib/server/manifests";
import { buildSourceDisable, buildSourceEnable, sourceReadKeys } from "@/lib/source-enable";
import {
  holdNote,
  versionActivity,
  versionBarLine,
  versionStage,
  versionWord,
  type VersionFacts,
} from "@/lib/story";
import { AGENT, ITEM_KEY, MemoryReads, hashOf, hosted, source } from "./helpers/agent-reads.ts";

const vector = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/vectors/${name}`, import.meta.url), "utf8"));

let e: MemoryReads;
beforeEach(() => {
  e = new MemoryReads();
});

async function open(hash: string): Promise<Review | null> {
  const input = await gatherReview(e.reads, hash);
  return input === null ? null : review(hash, input);
}

/** A source as the strategy list holds it: no order key, since it signs no order. */
const listed = (m: Record<string, any>, over: Record<string, unknown> = {}) =>
  e.strategy(m, { source: true, itemPublicKey: null, ...over });

describe("a data source under review", () => {
  test("is shown as a data source with its code, and may be signed without an order key", async () => {
    const m = source();
    listed(m);
    const r = await open(e.propose(m));
    expect(r?.blocked).toEqual([]);
    expect(r?.hash).toBe(hashOf(m));
    expect(modeOf(r!.manifest)).toBe("数据源");
    expect(r!.files!.map((f) => f.path)).toContain("strategy.py");
  });

  test("says when it reads: on a schedule, when looked at, or both", () => {
    expect(scheduleText({ every_secs: 300 })).toBe("每 5 分钟读一次");
    expect(scheduleText({ every_secs: 7200 })).toBe("每 2 小时读一次");
    expect(scheduleText({ every_secs: 90 })).toBe("每 90 秒读一次");
    expect(scheduleText({ max_age_secs: 60 })).toBe("打开时超过 60 秒就重读");
    expect(scheduleText({ every_secs: 3600, max_age_secs: 600 })).toBe(
      "每 1 小时读一次，打开时超过 600 秒就重读",
    );
  });

  test("says whether it holds a read-only key, and words its hosts by that", () => {
    const keyed = readSourceManifest(source({ read_key: true }))!;
    const bare = readSourceManifest(source())!;
    expect(readKeyWord(keyed)).toBe("持有只读密钥");
    expect(readKeyWord(bare)).toBe("不持有密钥");
    expect(readKeyWord(readSourceManifest(source({ read_key: false }))!)).toBe("不持有密钥");
    expect(hostsHeading(true)).toBe("这版代码持有只读密钥，除 OKX 外还能把数据发到");
    expect(hostsHeading(false)).toBe("这版代码除 OKX 外还能把数据发到");
  });

  test("lists what a next version changes: its schedule, its key, its hosts", async () => {
    const first = source();
    const code = first.code as { hash: string; entry: string };
    const second = source({
      run: { every_secs: 300, max_age_secs: 60 },
      read_key: true,
      code: { ...code, hosts: ["www.deribit.com"] },
    });
    e.propose(first);
    listed(first, { approvedManifest: hashOf(first), enabled: true, running: true });
    const r = await open(e.propose(second));
    expect(r?.blocked).toEqual([]);
    expect(r?.hosts).toEqual([{ name: "www.deribit.com", added: true }]);
    expect(r?.changes).toEqual([
      { label: "可发送数据到", before: "无", after: "www.deribit.com" },
      {
        label: "读取",
        before: "每 5 分钟读一次",
        after: "每 5 分钟读一次，打开时超过 60 秒就重读",
      },
      { label: "密钥", before: "不持有密钥", after: "持有只读密钥" },
    ]);
  });

  test("is not offered the passkey when the list holds its id as a strategy, or the reverse", async () => {
    const m = source();
    e.strategy(m, { itemPublicKey: ITEM_KEY });
    expect((await open(e.propose(m)))?.blocked).toEqual(["这份策略描述不属于引擎所指的数据源。"]);

    const other = new MemoryReads();
    const s = hosted();
    other.strategy(s, { source: true });
    const input = await gatherReview(other.reads, other.propose(s));
    expect((await review(hashOf(s), input!))?.blocked).toEqual([
      "这份策略描述不属于引擎所指的策略。",
    ]);
  });

  test("is not shown at all with a field the page does not know, or without a schedule", () => {
    expect(readAnyManifest(source())).not.toBeNull();
    expect(readAnyManifest(source({ trade_key: true }))).toBeNull();
    expect(readAnyManifest(source({ run: {} }))).toBeNull();
    expect(readAnyManifest(source({ run: { every_secs: 30 } }))).toBeNull();
  });
});

describe("what the passkey signs for a data source", () => {
  const ENABLES = vector("source_enable.json").valid as {
    name: string;
    source_enable: { id: string; body: Record<string, any> };
  }[];
  const named = (name: string) => ENABLES.find((v) => v.name === name)!.source_enable;
  const at = (expires: string) => new Date(Date.parse(expires) - 10 * 60_000);
  const bare = readSourceManifest(source())!;
  const keyed = readSourceManifest(source({ read_key: true }))!;

  test("to run one that holds no key is the shared vector, byte for byte", async () => {
    const want = named("enable a source that holds no key");
    const built = await buildSourceEnable(bare, "demo", null, {
      now: at(want.body.expires_at),
      nonce: want.body.nonce,
    });
    expect(canonicalize(built)).toBe(canonicalize(want));
    expect(sourceEnableProblems(built)).toEqual([]);
  });

  test("to run one with a key names the key and its subaccount, and never a trade key", async () => {
    const want = named("enable for live");
    const key = { keyId: want.body.read_key, uid: want.body.subaccount_uid };
    const built = await buildSourceEnable(keyed, "live", key, {
      now: at(want.body.expires_at),
      nonce: want.body.nonce,
    });
    // The vector names the keyless manifest's hash; everything else is the vector's.
    expect(built.body).toEqual({ ...want.body, manifest_hash: hashOf(keyed) });
    expect(sourceEnableProblems(built)).toEqual([]);
    expect(Object.keys(built.body)).not.toContain("keys");
    expect(JSON.stringify(built)).not.toContain("trade");
  });

  test("to take one off names the running version's hash and is the shared vector", async () => {
    const want = named("disable");
    const built = await buildSourceDisable(bare, want.body.manifest_hash, {
      now: at(want.body.expires_at),
      nonce: want.body.nonce,
    });
    expect(canonicalize(built)).toBe(canonicalize(want));
    await expect(buildSourceDisable(keyed, want.body.manifest_hash)).rejects.toThrow(
      "所示描述不是正在运行的版本",
    );
  });

  test("is not built with a key the manifest does not ask for, or without the one it asks for", async () => {
    const key = { keyId: "cd".repeat(32), uid: "448811" };
    await expect(buildSourceEnable(bare, "demo", key)).rejects.toThrow(
      "这个数据源不持有密钥，不能给它密钥",
    );
    await expect(buildSourceEnable(keyed, "demo", null)).rejects.toThrow(
      "这个数据源须选一把只读密钥",
    );
    await expect(buildSourceEnable(keyed, "demo", { ...key, uid: null })).rejects.toThrow(
      "只读密钥所属的子账户未知",
    );
  });

  test("is never a strategy's registration", async () => {
    const keys = {
      trade: { keyId: "ab".repeat(32), uid: "448811" },
      read: { keyId: "cd".repeat(32), uid: "448811" },
    };
    await expect(buildEnable(bare, ITEM_KEY, "demo", keys)).rejects.toThrow("数据源不能按策略启用");
    // A disable is built only from a strategy's manifest type.
    const off = await buildDisable(readAnyManifest(hosted()) as never, hashOf(hosted()));
    expect(off.body.type).toBe("strategy_registration");
  });
});

describe("the read-only keys a data source may be given", () => {
  const key = (over: Partial<LibraryKey>): LibraryKey => ({
    keyId: "aa".repeat(32),
    holder: "supervisor",
    name: null,
    state: "stored",
    reason: null,
    uid: "448811",
    label: null,
    env: "demo",
    ipBound: false,
    bound: null,
    ...over,
  });

  test("are the stored read-only keys of the environment that serve no other code", () => {
    const free = key({ keyId: "a1".repeat(32), name: "乙" });
    const own = key({ keyId: "a2".repeat(32), name: "丙", bound: { strategy: "Collars-001" } });
    const library = [
      free,
      own,
      key({ keyId: "a3".repeat(32), bound: { strategy: "SmaStrike-002" } }),
      key({ keyId: "a4".repeat(32), env: "live" }),
      key({ keyId: "a5".repeat(32), state: "refused" }),
      // A trade key is the signing machine's: a source is never offered one.
      key({ keyId: "a6".repeat(32), holder: "signer" }),
    ];
    expect(sourceReadKeys("Collars-001", "demo", library)).toEqual([own, free]);
  });

  test("include a key of a subaccount a strategy trades: a source only reads it", () => {
    const trade = key({
      keyId: "b1".repeat(32),
      holder: "signer",
      bound: { strategy: "SmaStrike-002" },
    });
    const read = key({ keyId: "b2".repeat(32) });
    expect(sourceReadKeys("Collars-001", "demo", [trade, read])).toEqual([read]);
  });
});

describe("a data source's enable, as its version page tells it", () => {
  const NOW = Date.parse("2026-12-09T09:00:00Z");
  const facts = (
    decision: { status: string; detail?: string; hold_ends?: string } | null,
    over: Partial<VersionFacts["strategy"]> = {},
  ): VersionFacts => ({
    hash: "h1",
    version: 1,
    overtakenBy: null,
    replaces: null,
    agent: "research-agent",
    versions: [{ hash: "h1", submittedAt: "2026-12-09T08:00:00Z", approved: false }],
    strategy: {
      approvedManifest: null,
      enabled: false,
      running: false,
      state: { state: "draft" },
      registration: {
        action: "enable",
        manifest: "h1",
        submittedAt: "2026-12-09T08:59:58Z",
        decision,
        env: "demo",
      },
      ...over,
    },
    keyNames: null,
    readKeyName: "行情只读",
    holder: "supervisor",
    sent: false,
  });

  test("is held by the supervisor, and undone on the page rather than in Telegram", () => {
    const held = facts({ status: "held", hold_ends: "2026-12-09T09:00:08Z" });
    const stage = versionStage(held, NOW);
    expect(stage).toEqual({ kind: "held", left: 8 });
    expect(versionBarLine(stage, "supervisor")).toBe("已批准，8 秒后放行");
    expect(versionBarLine(stage, "signer")).toBe("已批准，8 秒后放行，可在 Telegram 撤销");
    expect(holdNote("supervisor", 10)).toBe("批准后进程管理器先等 10 秒，这段时间可以在本页撤销。");
    expect(holdNote("signer", 10)).toBe("批准后签名机先等 10 秒，这段时间可以在 Telegram 撤销。");
    expect(versionActivity(held, NOW).slice(1)).toEqual([
      {
        actor: "human",
        who: "你",
        what: "用通行密钥批准，模拟盘，只读密钥 行情只读",
        at: "2026-12-09T08:59:58Z",
      },
      { actor: "engine", who: "进程管理器", what: "8 秒后放行", at: "2026-12-09T08:59:58Z" },
    ]);
  });

  test("waits for the supervisor once the hold this console estimates has run out", () => {
    const stage = versionStage(facts({ status: "held", hold_ends: "2026-12-09T08:59:59Z" }), NOW);
    expect(stage).toEqual({ kind: "signing" });
    expect(versionWord(stage, "supervisor")).toBe("已批准，等进程管理器");
    expect(versionBarLine(stage, "supervisor")).toBe("已批准，等进程管理器");
    expect(versionStage(facts(null), NOW)).toEqual({ kind: "signing" });
  });

  test("starts once the supervisor released it, and is live on its first heartbeat", () => {
    const applied = { status: "applied" };
    const starting = versionStage(facts(applied), NOW);
    expect(versionBarLine(starting, "supervisor")).toBe("进程管理器已放行，引擎正在启动");
    const live = facts(applied, {
      approvedManifest: "h1",
      enabled: true,
      state: { state: "running" },
    });
    expect(versionStage(live, NOW)).toEqual({ kind: "live" });
    expect(versionActivity(live, NOW).map((a) => `${a.who}${a.what}`)).toEqual([
      "research-agent提交了 v1",
      "你用通行密钥批准，模拟盘，只读密钥 行情只读",
      "进程管理器放行",
      "引擎启动了它",
    ]);
  });

  test("says the supervisor's reason when it refused, and that the human undid it", () => {
    const refused = facts({ status: "refused", detail: "只读密钥不属于这个子账户" });
    const stage = versionStage(refused, NOW);
    expect(versionWord(stage, "supervisor")).toBe("进程管理器拒绝");
    expect(versionBarLine(stage, "supervisor")).toBe("进程管理器拒绝了：只读密钥不属于这个子账户");
    expect(versionActivity(refused, NOW).at(-1)).toEqual({
      actor: "engine",
      who: "进程管理器",
      what: "拒绝了：只读密钥不属于这个子账户",
      at: null,
    });
    const undone = facts({ status: "undone" });
    expect(versionStage(undone, NOW)).toEqual({ kind: "off" });
    expect(versionActivity(undone, NOW).at(-1)?.what).toBe("撤销了批准");
  });
});

describe("the lists that show strategies", () => {
  test("label a data source's version on the approvals list", async () => {
    const m = source();
    const s = hosted();
    listed(m);
    e.strategy(s);
    for (const x of [m, s]) e.manifest(x);
    e.asked(m);
    e.asked(s);
    const requests = await gatherEnableRequests(e.reads, { [AGENT]: "research-agent" });
    const rows = await Promise.all(requests.map(enableRow));
    expect(rows.map((r) => [r.title, r.mode, r.state])).toEqual([
      [s.title, "hosted", "待审核"],
      [m.title, "source", "待审核"],
    ]);
    const items = versionItems(requests, new Map(rows.map((r) => [r.hash, r])), Date.now());
    expect(items.waiting.map((i) => [i.title, i.label])).toEqual([
      [s.title, undefined],
      [m.title, "数据源"],
    ]);
  });

  test("mark a data source on the run board", () => {
    const board = runBoard({
      strategies: [
        { id: "Collars-001", lifecycle: { state: "running" }, beatSecs: 60, source: true },
        { id: "SmaStrike-002", lifecycle: { state: "running" }, beatSecs: 60 },
      ],
      reports: [],
      now: 0,
    });
    expect(board.rows.map((r) => [r.id, r.source])).toEqual([
      ["Collars-001", true],
      ["SmaStrike-002", false],
    ]);
  });
});

describe("a data source's run page", () => {
  test("offers no pause, resume or close: only the commands the source declared", () => {
    expect(menuOf(null, true)).toEqual({ defaults: [], commands: [] });
    expect(menuOf(null).defaults.map((d) => d.label)).toEqual(["暂停开仓", "立刻平仓"]);
    const declared = {
      defaults: [],
      commands: [{ command: "window", description: "窗口" }],
    };
    expect(menuOf(declared, true).commands.map((c) => c.label)).toEqual(["窗口"]);
    expect(menuOf(declared, true).defaults).toEqual([]);
  });

  test("calls the report a data source's own word, and its next time a reading", () => {
    const now = Date.parse("2026-12-17T09:00:00Z");
    expect(reportedBy("数据源", "2026-12-17T08:57:00Z", now)).toBe("数据源自报 3 分钟前");
    expect(unanswered("数据源")).toBe("数据源暂未回应");
    expect(nextWord(true)).toBe("下次读取");
    expect(nextWord(false)).toBe("下次决策");
  });
});
