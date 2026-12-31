import { describe, expect, it } from "vite-plus/test";
import { amount, daily, decimals, decimalsOf, hourly, hoursOf, together } from "../src/funds.ts";
import { hashOf, hex } from "../src/bytes.ts";
import { MACHINES, step, type MachineName } from "../src/machine.ts";
import { keyBinding } from "../src/requests.ts";
import { numbered } from "../src/versions.ts";

describe("what a draft and a version are called", () => {
  it("a version by its number, whatever draft it was", () => {
    expect(numbered({ release: 10, draft: null })).toBe("第 10 版");
  });
  it("a draft by the version it would be and which draft of that", () => {
    expect(numbered({ release: null, draft: { of: 11, nth: 2 } })).toBe("第 11 版 第 2 稿");
  });
  it("one the engine said nothing of yet by no number", () => {
    expect(numbered({ release: null, draft: null })).toBe("新的一稿");
  });
});

describe("a state machine", () => {
  for (const [name, m] of Object.entries(MACHINES)) {
    it(`${name}: every event from every state moves as defined or changes nothing`, () => {
      const guards = Object.fromEntries(
        m.transitions.flatMap((t) => (t.when ? [[t.when, true]] : [])),
      );
      for (const state of Object.keys(m.states))
        for (const event of Object.keys(m.events))
          for (const g of [{}, guards]) {
            const first = m.transitions.find(
              (t) => t.from.includes(state) && t.on === event && (!t.when || t.when in g),
            );
            expect(step(name as MachineName, state, event, g)?.state).toBe(
              first && (first.to ?? state),
            );
          }
    });
  }
  it("refuses an event it does not know", () => {
    expect(() => step("order", "waiting", "HOPE")).toThrow("no event HOPE");
  });
});

describe("what a strategy has, day by day", () => {
  const said = [
    { day: "2026-12-18", value: 0.02 },
    { day: "2026-12-21", value: 0.03 },
  ];
  it("keeps a silent day at the figure before it and ends with what there is now", () => {
    expect(daily(said, 0.05, "2026-12-22", 4)).toEqual({
      list: [0.02, 0.02, 0.03, 0.05],
      before: 0.02,
    });
  });
  it("starts with the first day it said anything", () => {
    expect(daily(said, null, "2026-12-22", 30)).toEqual({
      list: [0.02, 0.02, 0.02, 0.03, 0.03],
      before: null,
    });
    expect(daily(undefined, null, "2026-12-22", 30)).toEqual({ list: [], before: null });
  });
  it("adds strategies up by the day, the younger from its first", () => {
    expect(together([[1, 2, 3], [10]])).toEqual([1, 2, 13]);
    expect(together([])).toEqual([]);
  });
  it("is a figure an hour too, a silent hour as the one before, each from its first", () => {
    const at = (time: string) => `2026-12-25T${time}:00.000Z`;
    const old = { at: [at("09:00"), at("10:00"), at("12:00")], value: [1, 2, 3] };
    const young = { at: [at("12:00")], value: [10] };
    const hours = hoursOf([old, young, undefined], Date.parse(at("13:40")));
    expect(hours.map((t) => new Date(t).getUTCHours())).toEqual([9, 10, 11, 12, 13]);
    expect(hourly(old, 5, hours)).toEqual([1, 2, 2, 3, 5]);
    expect(hourly(young, null, hours)).toEqual([10, 10]);
    expect(hourly(undefined, 7, hours)).toEqual([7]);
    expect(hourly(undefined, null, hours)).toEqual([]);
    expect(together([hourly(old, 5, hours), hourly(young, null, hours)])).toEqual([
      1, 2, 2, 13, 15,
    ]);
  });
  it("is written with as many figures as it takes to tell", () => {
    expect(amount(0.02048, decimals(0.02048))).toBe("0.02048");
    expect(amount(-0.00006, decimals(0.02048), "+")).toBe("−0.00006");
    expect(amount(1234.5, decimals(1234.5), "+")).toBe("+1,234.50");
    expect(amount(-12345678.9, 2)).toBe("−12,345,678.90");
    expect(amount(999.5, 2)).toBe("999.50");
    expect(amount(0.000001, decimals(0.02048), "+")).toBe("0");
  });
  it("a change is told in two figures at least, however little beside the whole", () => {
    const told = (n: number, funds: number) => amount(n, decimalsOf(n, funds));
    expect(told(-0.00015672, 1.01042)).toBe("−0.00016");
    expect(told(0.00639504, 1.01042)).toBe("0.0064");
    expect(told(0.25, 1.01042)).toBe("0.250");
    expect(told(12.5, 1234.5)).toBe("12.50");
    expect(told(0.00000001, 1.01042)).toBe("0.00000001");
    expect(told(0, 1.01042)).toBe("0");
  });
});

describe("what a key is sealed to the engine with", () => {
  it("is what it was when the keys there are now were sealed", async () => {
    const now = await keyBinding({ target: "k", secret: "read", capability: "okx" });
    const then = await hashOf({ key: "k", role: "read", venue: "okx" });
    expect(hex(now)).toBe(hex(then));
  });
});
