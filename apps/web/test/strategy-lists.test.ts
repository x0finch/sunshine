// The strategies page lists a strategy under 运行中 or 已保存 by what the supervisor stored of
// it; a version that only waits for a human's approval is shown on the approvals page and on
// neither list.
import { describe, expect, it } from "vite-plus/test";
import definition from "../../../contracts/strategy_lifecycle.json";
import type { LifecycleId } from "../src/lib/lifecycle";
import { strategyList, takeOffHeld, takingOff } from "../src/lib/strategy-lists";

const STATES = definition.states.map((s) => s.id as LifecycleId);

describe("the strategies page's lists", () => {
  it.each(["starting", "running", "restarting"] as const)(
    "lists a strategy the supervisor runs, or is about to start again, under 运行中: %s",
    (state) => {
      expect(strategyList({ state: { state }, approvedManifest: "ab" })).toBe("running");
      expect(strategyList({ state: { state }, approvedManifest: "ab", asked: true })).toBe(
        "running",
      );
    },
  );

  it("lists nowhere a strategy that only asks for its first version to be enabled", () => {
    expect(
      strategyList({ state: { state: "draft" }, approvedManifest: null, asked: true }),
    ).toBeNull();
  });

  it("lists under 已保存 every other strategy that runs nothing", () => {
    const rest = STATES.filter((s) => !["starting", "running", "restarting"].includes(s));
    expect(rest).toEqual(["draft", "stopping", "off"]);
    for (const state of rest) {
      expect(strategyList({ state: { state }, approvedManifest: null })).toBe("saved");
      expect(strategyList({ state: { state }, approvedManifest: "ab", asked: true })).toBe("saved");
    }
  });
});

describe("a take-off the signer has not applied yet", () => {
  const sent = "2026-12-11T10:00:00.000Z";
  const t = Date.parse(sent);
  const off = (decision: { status: string } | null, manifest = "ab") => ({
    approvedManifest: "ab",
    registration: { action: "disable" as const, manifest, submittedAt: sent, decision },
  });

  it("waits while the signer has not answered or holds it", () => {
    expect(takingOff(off(null), t + 60_000)).toBe(true);
    expect(takingOff(off({ status: "held" }), t + 60_000)).toBe(true);
  });

  it("offers 下线 again once it was undone or refused, or for another version", () => {
    expect(takingOff(off({ status: "undone" }), t + 60_000)).toBe(false);
    expect(takingOff(off({ status: "refused" }), t + 60_000)).toBe(false);
    expect(takingOff(off(null, "cd"), t + 60_000)).toBe(false);
    expect(takingOff({ approvedManifest: "ab", registration: null }, t)).toBe(false);
  });

  it("offers 下线 again once an unanswered take-off's signature expired", () => {
    expect(takingOff(off(null), t + 10 * 60_000)).toBe(false);
  });
});

describe("a data source's take-off in the supervisor's hold", () => {
  const sent = "2026-12-11T10:00:00.000Z";
  const t = Date.parse(sent);
  const held = (over: object = {}) => ({
    source: true,
    approvedManifest: "ab",
    registration: {
      action: "disable" as const,
      manifest: "ab",
      submittedAt: sent,
      decision: { status: "held", hold_ends: new Date(t + 10_000).toISOString() },
      request: "f".repeat(64),
    },
    ...over,
  });

  it("can be undone by its request while the hold lasts", () => {
    expect(takeOffHeld(held(), t + 2_500)).toEqual({ request: "f".repeat(64), left: 8 });
  });

  it("offers no undo once the hold is over, was undone, or for a strategy's take-off", () => {
    expect(takeOffHeld(held(), t + 10_000)).toBeNull();
    const undone = held();
    undone.registration.decision = {
      status: "undone",
      hold_ends: undone.registration.decision.hold_ends,
    };
    expect(takeOffHeld(undone, t + 2_500)).toBeNull();
    expect(takeOffHeld(held({ source: false }), t + 2_500)).toBeNull();
  });
});
