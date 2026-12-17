// A human reviewing a manifest version an agent asked to enable: what the page shows from
// what the databases hold, and what stops the passkey from being offered. The databases are
// the outside world and are faked; hashing, wording and diffs are the console's own.
import { beforeEach, describe, expect, test } from "vite-plus/test";
import { fullDiff } from "@/lib/code-diff";
import { review, type Review } from "@/lib/review";
import { gatherEnableRequests, gatherReview } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { MemoryReads, BUNDLE, hashOf, hosted, remote } from "./helpers/agent-reads.ts";

let e: MemoryReads;
beforeEach(() => {
  e = new MemoryReads();
});

/** Opens the review page's content for a hash, as the browser does. */
async function open(hash: string): Promise<Review | null> {
  const input = await gatherReview(e.reads, hash);
  return input === null ? null : review(hash, input);
}

describe("a first hosted version", () => {
  test("is shown with its code, and may be signed", async () => {
    const m = hosted();
    e.strategy(m);
    const r = await open(e.propose(m));
    expect(r?.blocked).toEqual([]);
    expect(r?.hash).toBe(hashOf(m));
    expect(r?.changes).toBeNull();
    // The entry's file first, where a reviewer starts reading; then the rest by path.
    expect(r!.files!.map((f) => [f.path, f.state])).toEqual([
      ["strategy.py", "added"],
      ["lib/notes.md", "added"],
    ]);
    expect(r!.files![0]!.text).toBe(BUNDLE.files["strategy.py"]);
  });
});

describe("a version whose code reaches hosts besides the venue", () => {
  const code = hosted().code as { hash: string; entry: string };
  const reaching = (...hosts: string[]) => hosted({ code: { ...code, hosts } });

  test("shows each host, and none for a version that declares none", async () => {
    const m = reaching("www.deribit.com", "api.alternative.me");
    e.strategy(m);
    const r = await open(e.propose(m));
    expect(r?.blocked).toEqual([]);
    expect(r?.hash).toBe(hashOf(m));
    expect(r?.hosts).toEqual([
      { name: "www.deribit.com", added: false },
      { name: "api.alternative.me", added: false },
    ]);
    const plain = new MemoryReads();
    plain.strategy(hosted());
    const input = await gatherReview(plain.reads, plain.propose(hosted()));
    expect((await review(hashOf(hosted()), input!))?.hosts).toEqual([]);
  });

  test("marks a host the approved version did not reach, and lists the change", async () => {
    const first = reaching("www.deribit.com");
    const second = reaching("www.deribit.com", "api.alternative.me");
    e.propose(first);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: true, running: true });
    const r = await open(e.propose(second));
    expect(r?.hosts).toEqual([
      { name: "www.deribit.com", added: false },
      { name: "api.alternative.me", added: true },
    ]);
    expect(r?.changes).toEqual([
      {
        label: "可发送数据到",
        before: "www.deribit.com",
        after: "www.deribit.com、api.alternative.me",
      },
    ]);
  });

  test("is not shown at all when a host is not a name the proxy would take", async () => {
    for (const host of ["10.0.0.1", "*.deribit.com", "https://www.deribit.com", "localhost"]) {
      const m = reaching(host);
      e.strategy(m);
      expect(await open(e.propose(m))).toBeNull();
    }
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
  const second = hosted({
    title: "Sell two-week BTC puts, larger",
    code: { hash: hashOf(bundle2), entry: "strategy:Strategy" },
  });

  test("shows field by field what changed, and the code line by line", async () => {
    e.propose(first);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: true, running: true });
    const r = await open(e.propose(second, bundle2));
    expect(r?.blocked).toEqual([]);
    expect(r?.changes).toEqual([
      {
        label: "标题",
        before: "Sell two-week BTC puts at the 30-day average",
        after: "Sell two-week BTC puts, larger",
      },
      { label: "策略代码", before: shortCode(hashOf(BUNDLE)), after: shortCode(hashOf(bundle2)) },
    ]);
    expect(r!.files!.map((f) => [f.path, f.state, f.added, f.removed])).toEqual([
      ["strategy.py", "changed", 1, 1],
      ["lib/notes.md", "removed", 0, 1],
      ["lib/util.py", "added", 1, 0],
    ]);
    const changed = r!.files![0]!.lines.filter((l) => l.kind === "add" || l.kind === "remove");
    expect(changed).toEqual([
      { kind: "remove", text: "        return None" },
      { kind: "add", text: "        return self.sell()" },
    ]);
    // The editor shows the whole file, each change where it stands among the unchanged lines.
    const f = r!.files![0]!;
    const full = fullDiff(f.before!, f.text);
    expect(full.filter((l) => l.kind === "same").map((l) => l.text)).toEqual(
      f
        .before!.replace(/\n$/, "")
        .split("\n")
        .filter((t) => t !== "        return None"),
    );
    const at = full.findIndex((l) => l.kind === "remove");
    expect(full.slice(at, at + 2).map((l) => [l.kind, l.old, l.now])).toEqual([
      ["remove", at + 1, null],
      ["add", null, at + 1],
    ]);
  });

  test("is not signed when the approved code it is compared with has been changed", async () => {
    e.propose(first);
    e.strategy(first, { approvedManifest: hashOf(first), enabled: true });
    const hash = e.propose(second, bundle2);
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

  test("a manifest with another title under the old hash", async () => {
    const raised = { ...m, title: "Something else" };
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

  test("missing code", async () => {
    const bare = new MemoryReads();
    bare.strategy(m);
    bare.manifest(m);
    const input = await gatherReview(bare.reads, hash);
    const r = await review(hash, input!);
    expect(r?.blocked).toEqual(["策略代码与策略描述指定的哈希不符。"]);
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

test("a remote version has no code", async () => {
  const m = remote();
  e.strategy(m);
  e.asked(m);
  const r = await open(e.manifest(m));
  expect(r?.blocked).toEqual([]);
  expect(r?.files).toBeNull();
});

describe("a version a newer one of the same strategy overtook", () => {
  const v1 = hosted();
  const v2 = hosted({ title: "Sell two-week BTC puts, smaller" });
  const v3 = hosted({ title: "Sell two-week BTC puts, smallest" });

  test("is closed: its review offers no enable and names the version that closed it", async () => {
    e.strategy(v1);
    e.propose(v1);
    const h2 = e.propose(v2);
    const h3 = e.propose(v3);
    const old = await open(h2);
    expect(old?.version).toBe(2);
    expect(old?.overtakenBy).toEqual({ hash: h3, version: 3 });
    expect(old?.blocked).toEqual(["已被 v3 取代，只能查看。"]);
    // The newest is the one to review, and it replaces the one before it.
    const newest = await open(h3);
    expect(newest?.blocked).toEqual([]);
    expect(newest?.replaces).toEqual({ hash: h2, version: 2 });
    // In the approvals list the older request is closed, and nothing waits for it.
    const rows = await gatherEnableRequests(e.reads, {});
    expect(rows.map((r) => [r.version, r.latest, r.newest?.version, r.name])).toEqual([
      [3, true, 3, v3.title],
      [2, false, 3, v3.title],
      [1, false, 3, v3.title],
    ]);
  });

  test("closes even the version once approved: only the newest can go live again", async () => {
    e.propose(v1);
    e.strategy(v1, { approvedManifest: hashOf(v1), enabled: false });
    e.propose(v2);
    const r = await open(hashOf(v1));
    expect(r?.isApproved).toBe(true);
    expect(r?.blocked).toEqual(["已被 v2 取代，只能查看。"]);
  });
});
