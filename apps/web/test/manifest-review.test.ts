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
  test("is shown in plain words with its code, settings and risk caps, and may be signed", async () => {
    const m = hosted();
    e.strategy(m);
    const r = await open(e.propose(m));
    expect(r?.blocked).toEqual([]);
    expect(r?.hash).toBe(hashOf(m));
    expect(r?.changes).toBeNull();
    expect(slotLines(r!.manifest).map((s) => `${s.slot}: ${s.text}`)).toEqual([
      "main-trade: OKX key that can place orders, held by the signing machine",
      "main-read: OKX key that can only read, held by the engine",
    ]);
    expect(limitLines(r!.manifest.limits).map((l) => l.text)).toEqual([
      "Trades only instruments whose name starts with BTC-USD-.",
      "At most 5 contracts in one order.",
      "A limit price at most 5% on the unfavourable side of the mark price.",
      "At most 5 new orders a day (UTC). Closes and cancels are not counted.",
      "At most 20 contracts open at once, over all instruments, working orders counted as filled.",
      "At most 2 of the coin open at once: contracts times the venue's contract size, working orders counted as filled.",
    ]);
    const caps = r!.risk!.map((l) => l.text);
    expect(caps).toContain("Short notional at most 2.0 times the account's equity.");
    expect(caps).toContain("A sell priced at most 20% below the mark price.");
    expect(caps).toContain("Margin ratio halt: off.");
    expect(r!.files!.map((f) => [f.path, f.state])).toEqual([
      ["lib/notes.md", "added"],
      ["strategy.py", "added"],
    ]);
    expect(r!.files![1]!.text).toBe(BUNDLE.files["strategy.py"]);
    expect(r!.settings).toEqual({
      text: '{\n  "family": "sma_strike",\n  "size": "1",\n  "target_days": 14\n}\n',
      diff: null,
    });
    // The codes the signer's Telegram confirmation shows as 描述文件 and 代码.
    expect(r!.codes).toEqual({
      manifest: shortCode(hashOf(m)),
      code: shortCode(hashOf(BUNDLE)),
    });
  });

  test("every cap of the release's risk files has a sentence of its own", () => {
    for (const name of ["risk.yaml", "risk.pm_updown.yaml"]) {
      const lines = riskLines(riskText(name));
      expect(lines?.filter((l) => !l.known)).toEqual([]);
      expect(lines?.length).toBeGreaterThan(5);
    }
  });

  test("a cap this page has no sentence for is still shown, as written", () => {
    expect(riskLines("max_leverage: '3'\nnew_cap: 7\n")).toEqual([
      {
        key: "max_leverage",
        text: "Short notional at most 3 times the account's equity.",
        known: true,
      },
      { key: "new_cap", text: "new_cap: 7", known: false },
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
        label: "Title",
        before: "Sell two-week BTC puts at the 30-day average",
        after: "Sell two-week BTC puts, larger",
      },
      { label: "Code", before: shortCode(hashOf(BUNDLE)), after: shortCode(hashOf(bundle2)) },
      {
        label: "Settings",
        before: shortCode(hashOf(SETTINGS)),
        after: shortCode(hashOf(settings2)),
      },
      { label: "Largest order (contracts)", before: "5", after: "10", note: "looser" },
      { label: "New orders a day", before: "5", after: "3", note: "tighter" },
      { label: "Hosts", before: "www.okx.com", after: "www.okx.com, api.example.com" },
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
    expect(r?.blocked.join(" ")).toContain("Stale");
  });

  test("a first-looking version is stale once the strategy has an approved one", async () => {
    e.strategy(first, { approvedManifest: hashOf(second), enabled: true });
    e.manifest(second);
    const r = await open(e.manifest(first));
    expect(r?.blocked.join(" ")).toContain("Stale");
  });

  test("names a previous version though none was approved: stale", async () => {
    e.strategy(first);
    const r = await open(e.manifest(second));
    expect(r?.blocked.join(" ")).toContain("none was approved");
  });

  test("is not signed when the approved code it is compared with has been changed", async () => {
    e.propose(first);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: true });
    const hash = e.propose(second, bundle2, settings2);
    e.put(`/v1/code-bundles/${hashOf(BUNDLE)}`, { ...BUNDLE, files: { "strategy.py": "pass\n" } });
    const r = await open(hash);
    expect(r?.blocked).toEqual([
      "The approved code could not be checked, so no difference can be shown.",
    ]);
    e.bundle(BUNDLE);
  });

  test("the approved version itself can be put live again after it was taken off, not while live", async () => {
    e.propose(first);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: false });
    const off = await open(hashOf(first));
    expect(off?.blocked).toEqual([]);
    expect(off?.isApproved).toBe(true);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: true });
    expect((await open(hashOf(first)))?.blocked).toEqual([
      "This version is already approved and live.",
    ]);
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
    expect(blocked).toContain(
      "The manifest shown does not have the hash this page was opened for.",
    );
  });

  test("a code bundle with one changed line", async () => {
    const changed = {
      ...BUNDLE,
      files: { ...BUNDLE.files, "strategy.py": `${BUNDLE.files["strategy.py"]}import os\n` },
    };
    expect(await blockedAfter(() => e.put(`/v1/code-bundles/${hashOf(BUNDLE)}`, changed))).toEqual([
      "The code shown does not have the hash the manifest names.",
    ]);
  });

  test("a code bundle with a file added beside the reviewed ones", async () => {
    const more = { ...BUNDLE, files: { ...BUNDLE.files, "extra.py": "" } };
    expect(await blockedAfter(() => e.put(`/v1/code-bundles/${hashOf(BUNDLE)}`, more))).toEqual([
      "The code shown does not have the hash the manifest names.",
    ]);
  });

  test("settings with one changed value", async () => {
    expect(
      await blockedAfter(() =>
        e.put(`/v1/settings/${hashOf(SETTINGS)}`, { ...SETTINGS, size: "9" }),
      ),
    ).toEqual(["The settings shown do not have the hash the manifest names."]);
  });

  test("a risk file whose caps differ from the file the manifest names", async () => {
    const text = riskText("risk.yaml").replace('max_leverage: "2.0"', 'max_leverage: "20.0"');
    expect(
      await blockedAfter(() =>
        e.put("/v1/risk-files/risk.yaml", { name: "risk.yaml", hash: m.risk.hash, text }),
      ),
    ).toEqual(["The risk file risk.yaml in this release is not the one the manifest names."]);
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
      "The code shown does not have the hash the manifest names.",
      "The settings shown do not have the hash the manifest names.",
    ]);
  });

  test("a manifest with a field the page would not show is not reviewed at all", async () => {
    const extra = { ...m, withdraw: true };
    e.strategy(m);
    expect(await open(e.manifest(extra))).toBeNull();
  });

  test("a strategy whose item key the supervisor has not made yet", async () => {
    const blocked = await blockedAfter(() => e.strategy(m, { itemPublicKey: null }));
    expect(blocked).toEqual([
      "The supervisor has not made this strategy's item key yet. Reload in a moment.",
    ]);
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
