// The console's derivation of a strategy's state reproduces every shared vector, and shows each
// state by the one label the contract gives it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { LABEL, deriveState, stateText, type StateId } from "../src/lib/strategy-state";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/${path}`, import.meta.url), "utf8"));
const definition = read("strategy_states.json");

interface Case {
  name: string;
  state: StateId;
  slots: string[];
  facts: {
    now: string;
    hold_seconds: number;
    enabled: boolean;
    approved: string | null;
    requests: { manifest: string; previous: string | null; requested_at: string }[];
    registration: {
      action: "enable" | "disable";
      manifest: string;
      submitted_at: string;
      expires_at: string;
    } | null;
    read_slots: string[];
    read_keys: string[];
  };
}
const cases: Case[] = read("vectors/strategy_state.json").cases;

describe("a strategy's state", () => {
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const f = c.facts;
    const got = deriveState({
      now: new Date(f.now),
      holdSeconds: f.hold_seconds,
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
              expiresAt: f.registration.expires_at,
            },
      readSlots: f.read_slots,
      readKeys: f.read_keys,
    });
    expect(got).toEqual({ state: c.state, slots: c.slots });
  });

  it("is shown by the contract's one label, the waiting slots after it", () => {
    for (const s of definition.states) expect(LABEL[s.id as StateId]).toBe(s.label);
    expect(new Set(cases.map((c) => c.state))).toEqual(new Set(Object.keys(LABEL)));
    expect(stateText({ state: "waiting_for_keys", slots: ["main-read", "alt-read"] })).toBe(
      "已批准 · 待录入密钥：main-read, alt-read",
    );
    expect(stateText({ state: "running", slots: [] })).toBe("已上线");
  });
});
