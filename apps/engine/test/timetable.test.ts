// A strategy's timetable: when its timed actions come, and what it may set.
import { expect, test } from "bun:test";
import { cronProblem } from "@sunshine/strategy/cron";
import { manifestIn } from "@sunshine/strategy/package";
import {
  dueOf,
  nextOf,
  onward,
  timetableOf,
  tried,
  untilNext,
  written,
  type Timetable,
} from "../src/runs/timetable.ts";

const at = (text: string): Date => new Date(text);
const manifest = manifestIn({
  id: "timed",
  name: "定时",
  use: [],
  actions: {
    check: { title: "每日检查", cron: "7 9 * * *" },
    watch: { title: "盯持仓", cron: null },
    retry: { cron: null },
    tick: { every: "5m" },
    daily: { at: "09:00" },
    close: { label: "平仓" },
  },
});

test("T1 a cron comes at its time in UTC, whatever zone the machine is in", () => {
  const zone = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    expect(nextOf("7 9 * * *", at("2027-01-01T10:00:00Z"))).toBe("2027-01-02T09:07:00.000Z");
    const table = timetableOf(manifest, at("2027-01-01T08:00:00Z"));
    expect(table.check).toEqual({
      comes: { cron: "7 9 * * *" },
      next: "2027-01-01T09:07:00.000Z",
      own: false,
      tries: 0,
    });
    // every and at of a version of before are the crons they meant.
    expect(table.daily).toMatchObject({
      comes: { cron: "0 9 * * *" },
      next: "2027-01-01T09:00:00.000Z",
    });
    expect(table.tick).toMatchObject({
      comes: { cron: "*/5 * * * *" },
      next: "2027-01-01T08:05:00.000Z",
    });
    // Null: not until the strategy sets it.
    expect(Object.keys(table).sort()).toEqual(["check", "daily", "tick"]);
  } finally {
    // Set to undefined it would read "undefined": a zone left changed for every test after.
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("T1 what is due comes, the earliest first, and then at its next time", () => {
  const table = timetableOf(manifest, at("2027-01-01T08:00:00Z"));
  const nine = at("2027-01-01T09:00:00Z");
  // The every of five minutes, missed since 08:05, is due before the one at nine.
  expect(dueOf(table, nine)).toBe("tick");
  expect(dueOf(onward(table, "tick", nine), nine)).toBe("daily");
  const later = onward(table, "check", at("2027-01-01T09:07:01Z"));
  expect(later.check!.next).toBe("2027-01-02T09:07:00.000Z");
  expect(untilNext(later, at("2027-01-01T08:00:00Z"))).toBe(300);
});

test("T2 the strategy changes how often one comes, or stops it; the same again moves nothing", () => {
  const now = at("2027-01-01T09:01:30Z");
  const table = written(
    timetableOf(manifest, now),
    manifest,
    "watch",
    { cron: "*/5 * * * *" },
    now,
  );
  expect(table.watch).toEqual({
    comes: { cron: "*/5 * * * *" },
    next: "2027-01-01T09:05:00.000Z",
    own: true,
    tries: 0,
  });
  expect(
    written(table, manifest, "watch", { cron: "*/5 * * * *" }, at("2027-01-01T09:04:00Z")),
  ).toBe(table);
  expect(written(table, manifest, "watch", null, now).watch).toBeUndefined();
  // One of its manifest's own may be set too, and then is the strategy's.
  expect(written(table, manifest, "check", { cron: "0 10 * * *" }, now).check!.own).toBe(true);
});

test("T3 one moment comes once and is gone, no sooner than a minute and no further than a year ahead", () => {
  const now = at("2027-01-01T09:07:00Z");
  const table = written({}, manifest, "retry", { at: "2027-01-01T09:12:00.000Z" }, now);
  expect(table.retry).toMatchObject({ comes: { once: true }, next: "2027-01-01T09:12:00.000Z" });
  expect(dueOf(table, at("2027-01-01T09:11:59Z"))).toBeNull();
  expect(dueOf(table, at("2027-01-01T09:12:00Z"))).toBe("retry");
  expect(onward(table, "retry", at("2027-01-01T09:12:00Z"))).toEqual({});
  // What is set for now or before comes a minute later, as a cron at its most: not in a loop.
  const now2 = written({}, manifest, "retry", { at: "2027-01-01T09:00:00.000Z" }, now);
  expect(now2.retry!.next).toBe("2027-01-01T09:08:00.000Z");
  expect(() => written({}, manifest, "retry", { at: "2028-01-03T00:00:00.000Z" }, now)).toThrow(
    "最晚一年内",
  );
});

test("T4 what the strategy may not set is refused, and says why", () => {
  const now = at("2027-01-01T09:00:00Z");
  expect(() => written({}, manifest, "wacth", { cron: "* * * * *" }, now)).toThrow(
    "manifest 里没有叫 “wacth” 的定时 action",
  );
  // Only what its manifest gives a cron: every and at of before are not the strategy's to change.
  expect(() => written({}, manifest, "tick", { cron: "* * * * *" }, now)).toThrow("tick");
  expect(() => written({}, manifest, "close", null, now)).toThrow("close");
  expect(() => written({}, manifest, "watch", { cron: "61 * * * *" }, now)).toThrow("分钟");
  expect(() => written({}, manifest, "watch", { cron: "0 0 30 2 *" }, now)).toThrow("永远不会到");
  expect(() => written({}, manifest, "watch", 5, now)).toThrow("ctx.cron takes");
  expect(() =>
    written({}, manifest, "watch", { cron: `${"1,".repeat(60)}1 * * * *` }, now),
  ).toThrow("最多 100 个字符");
  expect(() => written({}, manifest, "watch", { cron: "0 9 * * *\n" }, now)).toThrow("星期");
  // Whatever Bun would not take is refused too, not thrown at the engine.
  expect(() => nextOf("0 9 * * *\n", now)).toThrow("写得不对");
});

test("T5 what was missed while the engine was away comes once, then keeps its beat", () => {
  const table: Timetable = {
    watch: {
      comes: { cron: "*/5 * * * *" },
      next: "2027-01-01T09:05:00.000Z",
      own: true,
      tries: 0,
    },
  };
  const back = at("2027-01-01T09:21:10Z");
  expect(dueOf(table, back)).toBe("watch");
  const once = onward(table, "watch", back);
  expect(once.watch!.next).toBe("2027-01-01T09:25:00.000Z");
  expect(dueOf(once, back)).toBeNull();
  // What fell at its time three times is counted, and the count starts again once it came.
  expect(tried(tried(table, "watch"), "watch").watch!.tries).toBe(2);
  expect(onward(tried(table, "watch"), "watch", back).watch!.tries).toBe(0);
});

test("T4 the engine takes no cron that Bun.cron would not keep to", () => {
  const all = ["7 9 * * *", "*/5 * * * *", "0 9 * * MON-FRI", "5/15 * * * *", "0-30/10 * * * *"];
  all.push("@daily", "@hourly", "0 0 31 4,5 *", "0 0 30 2 1", "0 0 * JAN SUN", "1,2,3 * * * *");
  all.push("0 24 * * *", "0 0 0 * *", "0 0 * 13 *", "0 0 * * 8", "*/0 * * * *", "1,,2 * * * *");
  all.push("5-1 * * * *", "L * * * *", "@every", "0 0 31 4 *", "0 0 30 2 *", "* * * * * *", "");
  // Bun takes some spaces around and between fields and not others: the check takes only one each.
  all.push(
    "0 9 * * *\n",
    "\n0 9 * * *",
    "0 9 * * *\r",
    "0\t9 * * *",
    "0 9 * * *\u00a0",
    "0 9 * * * ",
  );
  for (const cron of all) {
    const taken = cronProblem(cron) === null;
    let keeps: boolean;
    try {
      keeps = Bun.cron.parse(cron, at("2027-01-01T00:00:00Z"), { tz: "UTC" }) !== null;
    } catch {
      keeps = false;
    }
    // What the check takes Bun keeps to; what it refuses Bun would not, never comes, or is spaced
    // in a way Bun takes only sometimes.
    const spaced = /^\s|\s$|\s\s|[^ \S]/.test(cron);
    expect([cron, taken]).toEqual([cron, keeps && !spaced]);
  }
});

test("T7 a version of before comes as it did: every and at as the crons they meant, at the times kept", () => {
  const old = manifestIn({
    ...{ id: "old", name: "旧写法", use: [] },
    actions: { check: { every: "1m" }, daily: { at: "09:00" }, fast: { every: "30s" } },
  });
  const now = at("2027-01-01T08:00:30Z");
  // What the engine of before kept for it is when each comes.
  const kept = { check: "2027-01-01T08:01:00.000Z", daily: "2027-01-01T09:00:00.000Z" };
  const table = timetableOf(old, now, kept);
  expect(table).toEqual({
    check: { comes: { cron: "* * * * *" }, next: kept.check, own: false, tries: 0 },
    daily: { comes: { cron: "0 9 * * *" }, next: kept.daily, own: false, tries: 0 },
  });
  expect(onward(table, "check", at("2027-01-01T08:01:00Z")).check!.next).toBe(
    "2027-01-01T08:02:00.000Z",
  );
  // One no cron can say does not come; the engine says so where it makes the timetable (todos.ts wind).
  expect(table.fast).toBeUndefined();
});
