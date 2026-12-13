// The list of versions agents asked a human to enable, as the console shows it.
import { beforeAll, expect, test } from "vite-plus/test";
import { enableRow } from "@/lib/enable-row";
import { gatherAgentStrategy, gatherEnableRequests } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { AGENT, MemoryReads, hashOf, hosted, remote } from "./helpers/agent-reads.ts";

let e: MemoryReads;
beforeAll(() => {
  e = new MemoryReads();
});

const NAMES = { [AGENT]: "research-agent" };

test("each request shows its agent, strategy, mode and the manifest's short code", async () => {
  const h = hosted();
  const r = remote();
  const next = remote({ title: "Second" });
  const latest = remote({ title: "Third" });
  e.strategy(h);
  e.strategy(r, { approvedManifest: hashOf(r), enabled: true });
  for (const m of [h, r, next, latest]) e.manifest(m);
  e.asked(r, { live: true });
  e.asked(h);
  e.asked(h);
  e.asked(next, { requestedBy: "agt_ffffffffffffffffffffffff" });
  e.asked(latest);
  const rows = await Promise.all((await gatherEnableRequests(e.reads, NAMES)).map(enableRow));
  // Newest first; the live version and the repeated request are left out, and a request a
  // later one of the same strategy overtook is shown as such.
  expect(rows).toEqual([
    {
      strategy: "Remote-001",
      hash: hashOf(latest),
      agent: "research-agent",
      mode: "remote",
      code: shortCode(hashOf(latest)),
      state: "待审核",
    },
    {
      strategy: "Remote-001",
      hash: hashOf(next),
      agent: "未知 Agent",
      mode: "remote",
      code: shortCode(hashOf(next)),
      state: "已过期",
    },
    {
      strategy: "SmaStrike-002",
      hash: hashOf(h),
      agent: "research-agent",
      mode: "hosted",
      code: shortCode(hashOf(h)),
      state: "待审核",
    },
  ]);
});

test("a request whose manifest is not the one its hash names shows no code", async () => {
  const m = hosted();
  const row = await enableRow({
    strategy: m.id,
    manifest: hashOf(m),
    body: { ...m, title: "Not what was hashed" },
    requestedBy: AGENT,
    agentName: "research-agent",
    requestedAt: "",
    approvedManifest: null,
    latest: true,
  });
  expect(row).toMatchObject({ code: null, mode: null, state: "无法读取" });
});

test("a built-in strategy is not an agent strategy", async () => {
  e.put("/v1/strategies/SmaStrike-001", { id: "SmaStrike-001", kind: "rule" });
  expect(await gatherAgentStrategy(e.reads, NAMES, "SmaStrike-001")).toBeNull();
  expect(await gatherAgentStrategy(e.reads, NAMES, "../items/pending")).toBeNull();
});
