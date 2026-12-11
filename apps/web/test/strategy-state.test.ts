// The console's derivation of a strategy's state reproduces every shared vector, and shows each
// state by the one label the contract gives it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import {
  LABEL,
  deriveState,
  runs,
  stateText,
  type Decision,
  type KeyReceipt,
  type StateFacts,
  type StateId,
} from "../src/lib/strategy-state";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/${path}`, import.meta.url), "utf8"));
const definition = read("strategy_states.json");

interface Case {
  name: string;
  state: StateId;
  slots: string[];
  hold_ends?: string;
  reason?: string;
  runs: boolean;
  facts: {
    enabled: boolean;
    approved: string | null;
    requests: { manifest: string; previous: string | null; requested_at: string }[];
    registration: {
      action: "enable" | "disable";
      manifest: string;
      submitted_at: string;
      decision: Decision | null;
    } | null;
    approval: Decision | null;
    read_slots: string[];
    read_keys: string[];
    read_bindings: Record<string, boolean>;
    trade_slots: string[];
    trade_receipts: KeyReceipt[];
  };
}
const cases: Case[] = read("vectors/strategy_state.json").cases;

describe("a strategy's state", () => {
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const f = c.facts;
    const facts: StateFacts = {
      enabled: f.enabled,
      approved: f.approved,
      requests: f.requests.map((r) => ({
        manifest: r.manifest,
        previous: r.previous,
        requestedAt: r.requested_at,
      })),
      registration:
        f.registration === null
          ? null
          : {
              action: f.registration.action,
              manifest: f.registration.manifest,
              submittedAt: f.registration.submitted_at,
              decision: f.registration.decision,
            },
      approval: f.approval,
      readSlots: f.read_slots,
      readKeys: f.read_keys,
      readBindings: f.read_bindings,
      tradeSlots: f.trade_slots,
      tradeReceipts: f.trade_receipts,
    };
    const { name: _name, facts: _facts, runs: run, ...want } = c;
    expect(deriveState(facts)).toEqual(want);
    expect(runs(facts)).toBe(run);
  });

  it("is shown by the contract's one label, then the slots, the hold's end or the reason", () => {
    for (const s of definition.states) expect(LABEL[s.id as StateId]).toBe(s.label);
    expect(new Set(cases.map((c) => c.state))).toEqual(new Set(Object.keys(LABEL)));
    expect(stateText({ state: "waiting_for_keys", slots: ["main-read", "main-trade"] })).toBe(
      "已批准 · 待绑定密钥：main-read, main-trade",
    );
    expect(stateText({ state: "held", slots: [], hold_ends: "2026-12-08T09:00:10Z" })).toBe(
      "已批准 · 持有期内：至 2026-12-08 09:00:10 UTC",
    );
    expect(stateText({ state: "refused", slots: [], reason: "expired" })).toBe("已拒绝：expired");
    expect(stateText({ state: "running", slots: [] })).toBe("已上线");
  });
});
