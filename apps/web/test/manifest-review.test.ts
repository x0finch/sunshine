// A human reviewing a manifest version an agent asked to enable: what the page shows from
// what the engine holds, and what stops the passkey from being offered. The engine is the
// outside world and is faked; hashing, wording and diffs are the console's own.
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { review, type Review } from "@/lib/review";
import { limitLines, slotLines } from "@/lib/manifest";
import { riskLines } from "@/lib/risk-file";
import { gatherReview } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import {
  AgentEngine,
  BUNDLE,
  SETTINGS,
  call,
  hashOf,
  hosted,
  remote,
  riskText,
  startEngine,
} from "./helpers/agent-engine.ts";

let e: AgentEngine;
beforeAll(async () => {
  e = await startEngine();
});
afterAll(() => e.stop());

/** Opens the review page's content for a hash, as the browser does. */
async function open(hash: string): Promise<Review | null> {
  const input = await gatherReview(call, hash);
  return input === null ? null : review(hash, input);
}

describe("a first hosted version", () => {
  test("is shown label by label with its code, settings and risk caps, and may be signed", async () => {
    const m = hosted();
    e.strategy(m);
    const r = await open(e.propose(m));
    expect(r?.blocked).toEqual([]);
    expect(r?.hash).toBe(hashOf(m));
    expect(r?.changes).toBeNull();
    expect(slotLines(r!.manifest).map((s) => [s.slot, s.venue, s.access, s.holder])).toEqual([
      ["main-trade", "OKX", "交易", "签名机"],
      ["main-read", "OKX", "只读", "引擎"],
    ]);
    expect(limitLines(r!.manifest.limits).map((l) => [l.label, l.value])).toEqual([
      ["可交易品种", "BTC-USD-*"],
      ["单笔最大张数", "5 张"],
      ["限价偏离标记价上限", "5%"],
      ["每日新开单数", "5 单"],
      ["最大持仓张数", "20 张"],
      ["最大持仓币量", "2"],
    ]);
    const caps = r!.risk!.map((l) => [l.label, l.value]);
    expect(caps).toContainEqual(["卖出名义价值上限", "权益的 2.0 倍"]);
    expect(caps).toContainEqual(["卖价低于标记价上限", "20%"]);
    expect(caps).toContainEqual(["保证金率停机线", "未启用"]);
    expect(r!.files!.map((f) => [f.path, f.state])).toEqual([
      ["lib/notes.md", "added"],
      ["strategy.py", "added"],
    ]);
    expect(r!.files![1]!.text).toBe(BUNDLE.files["strategy.py"]);
    expect(r!.settings).toEqual({
      text: '{\n  "family": "sma_strike",\n  "size": "1",\n  "target_days": 14\n}\n',
      diff: null,
    });
    // The codes the signer's Telegram confirmation shows as 策略描述 and 代码.
    expect(r!.codes).toEqual({
      manifest: shortCode(hashOf(m)),
      code: shortCode(hashOf(BUNDLE)),
    });
  });

  test("every cap of the release's risk files has a label of its own", () => {
    for (const name of ["risk.yaml", "risk.pm_updown.yaml"]) {
      const lines = riskLines(riskText(name));
      expect(lines?.filter((l) => !l.known)).toEqual([]);
      expect(lines?.length).toBeGreaterThan(5);
    }
  });

  test("a cap this page has no label for is still shown, as written", () => {
    expect(riskLines("max_leverage: '3'\nnew_cap: 7\n")).toEqual([
      { key: "max_leverage", label: "卖出名义价值上限", value: "权益的 3 倍", known: true },
      { key: "new_cap", label: "new_cap", value: "7", known: false },
    ]);
  });
});

describe("a version that replaces an approved one", () => {
  const first = hosted();
  const bundle2 = {
    ...BUNDLE,
    files: {
      "strategy.py": BUNDLE.files["strategy.py"]!.replace("return None", "return self.sell()"),
      "lib/util.py": "X = 1\n",
    },
  };
  const settings2 = { ...SETTINGS, size: "2" };
  const second = hosted({
    title: "Sell two-week BTC puts, larger",
    code: { hash: hashOf(bundle2), entry: "strategy:Strategy" },
    settings_hash: hashOf(settings2),
    limits: { ...first.limits, max_size: "10", max_orders_per_day: 3 },
    hosts: ["www.okx.com", "api.example.com"],
    previous: hashOf(first),
  });

  test("shows field by field what changed, and the code and settings line by line", async () => {
    e.propose(first);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: true, running: true });
    const r = await open(e.propose(second, bundle2, settings2));
    expect(r?.blocked).toEqual([]);
    expect(r?.changes).toEqual([
      {
        label: "标题",
        before: "Sell two-week BTC puts at the 30-day average",
        after: "Sell two-week BTC puts, larger",
      },
      { label: "策略代码", before: shortCode(hashOf(BUNDLE)), after: shortCode(hashOf(bundle2)) },
      {
        label: "参数",
        before: shortCode(hashOf(SETTINGS)),
        after: shortCode(hashOf(settings2)),
      },
      { label: "单笔最大张数", before: "5 张", after: "10 张", note: "looser" },
      { label: "每日新开单数", before: "5 单", after: "3 单", note: "tighter" },
      { label: "可访问的网站", before: "www.okx.com", after: "www.okx.com, api.example.com" },
    ]);
    expect(r!.files!.map((f) => [f.path, f.state, f.added, f.removed])).toEqual([
      ["lib/notes.md", "removed", 0, 1],
      ["lib/util.py", "added", 1, 0],
      ["strategy.py", "changed", 1, 1],
    ]);
    const changed = r!.files![2]!.lines.filter((l) => l.kind === "add" || l.kind === "remove");
    expect(changed).toEqual([
      { kind: "remove", text: "        return None" },
      { kind: "add", text: "        return self.sell()" },
    ]);
    expect(r!.settings!.diff!.filter((l) => l.kind === "add" || l.kind === "remove")).toEqual([
      { kind: "remove", text: '  "size": "1",' },
      { kind: "add", text: '  "size": "2",' },
    ]);
  });

  test("is stale, and cannot be signed, when it does not replace the version approved now", async () => {
    const other = hosted({ title: "Another approved version", previous: hashOf(first) });
    e.propose(other);
    e.strategy(first, { approvedManifest: hashOf(other), enabled: true });
    const r = await open(e.manifest(second));
    expect(r?.blocked.join(" ")).toContain("已过期");
  });

  test("a first-looking version is stale once the strategy has an approved one", async () => {
    e.strategy(first, { approvedManifest: hashOf(second), enabled: true });
    e.manifest(second);
    const r = await open(e.manifest(first));
    expect(r?.blocked.join(" ")).toContain("已过期");
  });

  test("names a previous version though none was approved: stale", async () => {
    e.strategy(first);
    const r = await open(e.manifest(second));
    expect(r?.blocked.join(" ")).toContain("尚无已批准版本");
  });

  test("is not signed when the approved code it is compared with has been changed", async () => {
    e.propose(first);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: true });
    const hash = e.propose(second, bundle2, settings2);
    e.put(`/v1/code-bundles/${hashOf(BUNDLE)}`, { ...BUNDLE, files: { "strategy.py": "pass\n" } });
    const r = await open(hash);
    expect(r?.blocked).toEqual(["已批准的策略代码未通过核对，无法显示差异。"]);
    e.bundle(BUNDLE);
  });

  test("the approved version itself can be put live again after it was taken off, not while live", async () => {
    e.propose(first);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: false });
    const off = await open(hashOf(first));
    expect(off?.blocked).toEqual([]);
    expect(off?.isApproved).toBe(true);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: true });
    expect((await open(hashOf(first)))?.blocked).toEqual(["该版本已批准并已上线。"]);
  });
});

describe("content that is not what its hash names blocks signing", () => {
  const m = hosted();
  const hash = hashOf(m);

  async function blockedAfter(tamper: () => void): Promise<string[]> {
    e.strategy(m);
    e.propose(m);
    tamper();
    const r = await open(hash);
    return r?.blocked ?? ["nothing shown"];
  }

  test("a manifest with a raised limit under the old hash", async () => {
    const raised = { ...m, limits: { ...m.limits, max_size: "500" } };
    const blocked = await blockedAfter(() =>
      e.put(`/v1/manifests/${hash}`, {
        hash,
        strategy: m.id,
        body: raised,
        submittedBy: "x",
        submittedAt: "",
      }),
    );
    expect(blocked).toContain("策略描述的内容与本页地址中的哈希不符。");
  });

  test("a code bundle with one changed line", async () => {
    const changed = {
      ...BUNDLE,
      files: { ...BUNDLE.files, "strategy.py": `${BUNDLE.files["strategy.py"]}import os\n` },
    };
    expect(await blockedAfter(() => e.put(`/v1/code-bundles/${hashOf(BUNDLE)}`, changed))).toEqual([
      "策略代码与策略描述指定的哈希不符。",
    ]);
  });

  test("a code bundle with a file added beside the reviewed ones", async () => {
    const more = { ...BUNDLE, files: { ...BUNDLE.files, "extra.py": "" } };
    expect(await blockedAfter(() => e.put(`/v1/code-bundles/${hashOf(BUNDLE)}`, more))).toEqual([
      "策略代码与策略描述指定的哈希不符。",
    ]);
  });

  test("settings with one changed value", async () => {
    expect(
      await blockedAfter(() =>
        e.put(`/v1/settings/${hashOf(SETTINGS)}`, { ...SETTINGS, size: "9" }),
      ),
    ).toEqual(["参数与策略描述指定的哈希不符。"]);
  });

  test("a risk file whose caps differ from the file the manifest names", async () => {
    const text = riskText("risk.yaml").replace('max_leverage: "2.0"', 'max_leverage: "20.0"');
    expect(
      await blockedAfter(() =>
        e.put("/v1/risk-files/risk.yaml", { name: "risk.yaml", hash: m.risk.hash, text }),
      ),
    ).toEqual(["本次发布中的风控文件 risk.yaml 与策略描述指定的不一致。"]);
    e.put("/v1/risk-files/risk.yaml", {
      name: "risk.yaml",
      hash: m.risk.hash,
      text: riskText("risk.yaml"),
    });
  });

  test("missing code or settings", async () => {
    const bare = new AgentEngine();
    await bare.start();
    bare.strategy(m);
    bare.manifest(m);
    const input = await gatherReview(
      (path) => fetch(bare.url + path, { headers: { authorization: `Bearer ${bare.token}` } }),
      hash,
    );
    const r = await review(hash, input!);
    await bare.stop();
    expect(r?.blocked).toEqual([
      "策略代码与策略描述指定的哈希不符。",
      "参数与策略描述指定的哈希不符。",
    ]);
  });

  test("a manifest with a field the page would not show is not reviewed at all", async () => {
    const extra = { ...m, withdraw: true };
    e.strategy(m);
    expect(await open(e.manifest(extra))).toBeNull();
  });

  test("a strategy whose item key the supervisor has not made yet", async () => {
    const blocked = await blockedAfter(() => e.strategy(m, { itemPublicKey: null }));
    expect(blocked).toEqual(["进程管理器尚未生成该策略的订单签名密钥。"]);
  });
});

test("a remote version has no code or settings, and reaches no host", async () => {
  const m = remote();
  e.strategy(m);
  e.asked(m);
  const r = await open(e.manifest(m));
  expect(r?.blocked).toEqual([]);
  expect(r?.files).toBeNull();
  expect(r?.settings).toBeNull();
  expect(r?.codes.code).toBeNull();
  expect(r?.manifest.hosts).toEqual([]);
});
