// The list of versions agents asked a human to enable, and the state of each agent strategy's
// key slots, as the console shows them.
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { enableRow } from "@/lib/enable-row";
import { readManifest } from "@/lib/manifest";
import { gatherAgentStrategy, gatherEnableRequests } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { agentState, slotStatus, waitingReadSlots } from "@/lib/slots";
import {
  AGENT,
  AgentEngine,
  call,
  hashOf,
  hosted,
  remote,
  startEngine,
} from "./helpers/agent-engine.ts";

let e: AgentEngine;
beforeAll(async () => {
  e = await startEngine();
});
afterAll(() => e.stop());

const NAMES = { [AGENT]: "research-agent" };

test("each request shows its agent, strategy, mode and the manifest's short code", async () => {
  const h = hosted();
  const r = remote();
  const next = remote({ title: "Second", previous: hashOf(r) });
  const orphan = remote({ title: "Third", previous: hashOf(next) });
  e.strategy(h);
  e.strategy(r, { approvedManifest: hashOf(r), enabled: true });
  for (const m of [h, r, next, orphan]) e.manifest(m);
  e.asked(r, { live: true });
  e.asked(h);
  e.asked(h);
  e.asked(next, { requestedBy: "agt_ffffffffffffffffffffffff" });
  e.asked(orphan);
  const rows = await Promise.all((await gatherEnableRequests(call, NAMES)).map(enableRow));
  // Newest first; the live version and the repeated request are left out.
  expect(rows).toEqual([
    {
      strategy: "Remote-001",
      hash: hashOf(orphan),
      agent: "research-agent",
      mode: "remote",
      code: shortCode(hashOf(orphan)),
      state: "Stale",
    },
    {
      strategy: "Remote-001",
      hash: hashOf(next),
      agent: "Unknown agent",
      mode: "remote",
      code: shortCode(hashOf(next)),
      state: "Waiting for review",
    },
    {
      strategy: "SmaStrike-002",
      hash: hashOf(h),
      agent: "research-agent",
      mode: "hosted",
      code: shortCode(hashOf(h)),
      state: "Waiting for review",
    },
  ]);
});

test("a request whose manifest is not the one its hash names shows no code", async () => {
  const m = hosted();
  const row = await enableRow({
    strategy: m.id,
    manifest: hashOf(m),
    body: { ...m, hosts: ["evil.example.com"] },
    requestedBy: AGENT,
    agentName: "research-agent",
    requestedAt: "",
    approvedManifest: null,
  });
  expect(row).toMatchObject({ code: null, mode: null, state: "Cannot be read" });
});

test("the key page knows which read slots wait, and says it cannot know trade slots", async () => {
  const m = hosted();
  e.manifest(m);
  e.strategy(m, {
    approvedManifest: hashOf(m),
    enabled: true,
    readKeys: { "main-read": null },
  });
  const waiting = await gatherAgentStrategy(call, NAMES, m.id);
  expect(waiting?.agentName).toBe("research-agent");
  const slots = slotStatus(readManifest(waiting!.approved!.body)!, waiting!.strategy.readKeys);
  expect(slots.map((s) => [s.slot, s.holder, s.held, s.text])).toEqual([
    [
      "main-trade",
      "Signing machine",
      null,
      "Not visible here: only the signing machine knows. Its Telegram message says when the key is stored.",
    ],
    ["main-read", "Engine", false, "Waiting for a key"],
  ]);
  expect(waitingReadSlots(slots)).toEqual(["main-read"]);
  // The order a human follows: approval, then keys, then the strategy runs.
  expect(agentState({ approvedManifest: null, enabled: false }, null)).toBe(
    "Waiting for your approval",
  );
  expect(agentState(waiting!.strategy, slots)).toBe("Approved · waiting for a key: main-read");

  e.strategy(m, {
    approvedManifest: hashOf(m),
    enabled: true,
    readKeys: { "main-read": "0a1b2c3d4e5f" },
  });
  const stored = await gatherAgentStrategy(call, NAMES, m.id);
  const after = slotStatus(readManifest(stored!.approved!.body)!, stored!.strategy.readKeys);
  expect(after[1]).toMatchObject({ held: true, text: "Key stored (0a1b2c3d4e5f)" });
  expect(waitingReadSlots(after)).toEqual([]);
  expect(agentState(stored!.strategy, after)).toBe("Live");
  expect(agentState({ ...stored!.strategy, enabled: false }, after)).toBe("Off");
});

test("a built-in strategy has no manifest key page", async () => {
  e.put("/v1/strategies/SmaStrike-001", { id: "SmaStrike-001", kind: "rule" });
  expect(await gatherAgentStrategy(call, NAMES, "SmaStrike-001")).toBeNull();
  expect(await gatherAgentStrategy(call, NAMES, "../items/pending")).toBeNull();
});
