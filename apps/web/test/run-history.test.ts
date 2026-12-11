// The history of a strategy's state and returns (#72 phase 2), from what its host's risk
// monitor records.
import { describe, expect, test } from "vite-plus/test";
import { axisLabel, curveOf, isRange, midnight, stateHistory } from "@/lib/run-history";
import { titleOf } from "@/lib/titles";

describe("today", () => {
  // Summer dates: British Columbia keeps UTC-7 from November 2026 on, which older time zone
  // data does not know, so winter dates would read differently on different machines.
  test("starts at midnight in the engine's time zone", () => {
    // 12:00 UTC on 06-15 is 05:00 in Vancouver (UTC-7): the day began at 07:00 UTC.
    expect(midnight(Date.parse("2026-06-15T12:00:00.250Z"))).toBe("2026-06-15T07:00:00.000Z");
    // 03:00 UTC on 06-15 is still 06-14 in Vancouver.
    expect(midnight(Date.parse("2026-06-15T03:00:00Z"))).toBe("2026-06-14T07:00:00.000Z");
  });

  test("allows for the clocks changing between midnight and now", () => {
    const ny = "America/New_York";
    // 2026-03-08: from UTC-5 to UTC-4 at 02:00. Its midnight was 05:00 UTC.
    expect(midnight(Date.parse("2026-03-08T20:00:00Z"), ny)).toBe("2026-03-08T05:00:00.000Z");
    // 2026-11-01: back from UTC-4 to UTC-5 at 02:00. Its midnight was 04:00 UTC.
    expect(midnight(Date.parse("2026-11-01T20:00:00Z"), ny)).toBe("2026-11-01T04:00:00.000Z");
  });

  test("can be read in another zone", () => {
    expect(midnight(Date.parse("2026-12-11T12:00:00Z"), "UTC")).toBe("2026-12-11T00:00:00.000Z");
  });
});

describe("the equity curve", () => {
  test("keeps the samples that are numbers", () => {
    expect(
      curveOf([
        { strategy: "a", ts: "2026-12-11T08:00:00.000Z", equity: "1.25" },
        { strategy: "a", ts: "2026-12-11T09:00:00.000Z", equity: "NaN" },
      ]),
    ).toEqual([{ ts: "2026-12-11T08:00:00.000Z", equity: 1.25 }]);
  });

  test("labels a day by the hour and longer ranges by date and hour, in local time", () => {
    expect(axisLabel("2026-06-15T07:05:00.000Z", "1d")).toBe("00:05");
    expect(axisLabel("2026-06-15T07:05:00.000Z", "7d")).toBe("06-15 00:05");
  });

  test("takes only the ranges it knows", () => {
    expect(["1d", "7d", "30d", "1y", undefined].map(isRange)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("the state history", () => {
  const halted = { ts: "2026-12-11T09:00:00.000Z", state: "HALTED", reason: "margin" };
  const reducing = { ts: "2026-12-11T08:00:00.000Z", state: "REDUCING", reason: "loss" };

  test("lists the tightenings newest first", () => {
    expect(stateHistory([halted, reducing], { ...halted, ts: "2026-12-11T09:00:01.000Z" })).toEqual(
      [halted, reducing],
    );
  });

  test("adds the row as it is now when it changed after the last tightening: a resume", () => {
    const resumed = { ts: "2026-12-11T10:00:00.000Z", state: "ACTIVE", reason: "resumed by hz" };
    expect(stateHistory([halted, reducing], resumed)).toEqual([resumed, halted, reducing]);
  });

  test("shows the row alone when nothing was ever tightened", () => {
    const start = { ts: "2026-12-01T00:00:00.000Z", state: "ACTIVE", reason: "" };
    expect(stateHistory([], start)).toEqual([start]);
    expect(stateHistory([], null)).toEqual([]);
  });
});

describe("the order timeline", () => {
  test("has its own title", () => {
    expect(titleOf("/run/a/orders")).toBe("订单和回执 · Sunshine");
    expect(titleOf("/run/a")).toBe("策略运行 · Sunshine");
  });
});
