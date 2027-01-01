// When a strategy's timed actions come, as the phone says it, and when it missed one (V1, V2).
import type { TimedEntry } from "@sunshine/shared/records";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { howOf, isLate, nextOf } from "@/timetable";
import { strategy } from "./made";

const NOW = Date.parse("2027-01-01T08:30:00Z");
const MINUTE = 60_000;
const DAY = 86_400_000;
const cron = (c: string, own = false): TimedEntry => ({
  name: "a",
  title: "a",
  comes: { cron: c },
  own,
});
const once = (at: number): TimedEntry => ({
  name: "b",
  title: "b",
  comes: { at: new Date(at).toISOString() },
  own: true,
});
const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

describe("V1 how often and when next", () => {
  it("what comes by the minute is said the same everywhere", () => {
    expect(howOf(cron("* * * * *"))).toBe("每分钟");
    expect(howOf(cron("*/5 * * * *"))).toBe("每隔 5 分钟");
  });
  it("what comes at an hour is said in the phone's time", () => {
    process.env.TZ = "Asia/Shanghai";
    expect(howOf(cron("0 9 * * *"))).toBe("每天 17:00");
    process.env.TZ = "UTC";
    expect(howOf(cron("0 9 * * *"))).toBe("每天 09:00");
  });
  it("one set for once is said so", () => {
    expect(howOf(once(NOW + MINUTE))).toBe("只一次");
  });
  it("comes next at its next time after now, or at the moment set", () => {
    expect(nextOf(cron("*/5 * * * *"), NOW)).toBe(Date.parse("2027-01-01T08:35:00Z"));
    expect(nextOf(cron("0 9 * * *"), NOW)).toBe(Date.parse("2027-01-01T09:00:00Z"));
    expect(nextOf(once(NOW + 4 * MINUTE), NOW)).toBe(NOW + 4 * MINUTE);
  });
});

describe("V2 a strategy is late only when it missed a time", () => {
  const worked = (ago: number, timetable?: TimedEntry[], state = "running") =>
    strategy({ state, updatedAt: new Date(NOW - ago).toISOString(), timetable });
  it("one that comes once a day is not late the rest of the day", () => {
    // It worked at 09:00 yesterday; the next is at 09:00 today, half an hour from now.
    expect(isLate(worked(DAY - 30 * MINUTE, [cron("0 9 * * *")]), NOW)).toBe(false);
  });
  it("one that missed its time is, once ten minutes went by", () => {
    const every5 = [cron("*/5 * * * *")];
    expect(isLate(worked(9 * MINUTE, every5), NOW)).toBe(false);
    expect(isLate(worked(21 * MINUTE, every5), NOW)).toBe(true);
    expect(isLate(worked(2 * DAY, [cron("0 9 * * *")]), NOW)).toBe(true);
    expect(isLate(worked(DAY, [once(NOW - 20 * MINUTE)]), NOW)).toBe(true);
  });
  it("one that only answers buttons, one taken off and one that never worked are never late", () => {
    expect(isLate(worked(30 * DAY, []), NOW)).toBe(false);
    expect(isLate(worked(3 * DAY, [cron("* * * * *")], "off"), NOW)).toBe(false);
    expect(
      isLate(strategy({ state: "running", updatedAt: "", timetable: [cron("* * * * *")] }), NOW),
    ).toBe(false);
  });
  it("one an engine of before said, without a timetable, once it last worked more than a day ago", () => {
    expect(isLate(worked(DAY), NOW)).toBe(false);
    expect(isLate(worked(DAY + 1000), NOW)).toBe(true);
  });
});
