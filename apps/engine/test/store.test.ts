// The engine's own storage: a file of its own on the machine's disk, and a figure's course.
import { expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HISTORY_CHARACTERS, Store, type ReadPoints } from "../src/store/store.ts";

const START = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60_000;
const at = (minute: number) => new Date(START + minute * MINUTE).toISOString();

/** A stand-in for D1 holding a point a minute for so many minutes, newest first as it answers. */
/** A stand-in for D1 holding a point a minute for so many minutes, given as the engine reads it: the
 * newest, as many as asked for or as fit what a strategy is given at once. */
const keptFor = (minutes: number, valueOf: (m: number) => unknown = (m) => m) => {
  const asked: string[] = [];
  const read: ReadPoints = (_strategy, _field, since, most) => {
    asked.push(since);
    const newestFirst: [string, unknown][] = [];
    for (let m = minutes - 1; m >= 0 && at(m) >= since; m--) newestFirst.push([at(m), valueOf(m)]);
    const given: [string, unknown][] = [];
    let characters = 0;
    for (const p of newestFirst) {
      if (given.length >= most || characters >= HISTORY_CHARACTERS) break;
      given.push(p);
      characters += p[0].length + JSON.stringify(p[1]).length + 6;
    }
    const cut = given.length < newestFirst.length;
    return Promise.resolve({ points: given.reverse(), cut });
  };
  return { asked, read };
};

const opened = () =>
  new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("sunshine-engine-")));

test("the storage is a folder only the engine may enter, and goes with it", () => {
  const before = opened();
  const store = new Store(() => new Date(START));
  const made = [...opened()].filter((name) => !before.has(name));
  expect(made.length).toBe(1);
  const folder = join(tmpdir(), made[0]!);
  const mode = statSync(folder).mode & 0o777;
  expect(mode).toBe(0o700);
  store.close();
  expect(opened().has(made[0]!)).toBe(false);
});

test("a course of more than is asked for is read from D1 once, for any earlier since", async () => {
  // A figure kept every minute for a week and more: D1 answers the newest `most` of it.
  const kept = keptFor(10_080);
  let minute = 10_080;
  const store = new Store(() => new Date(START + minute * MINUTE), kept.read);
  store.load({
    generation: 1,
    things: [],
    history: { machines: [], rows: [] },
    counters: {},
    packages: [],
    lastPackage: 0,
  });
  const weekAgo = at(minute - 7 * 24 * 60);
  const first = await store.points("s", "f", weekAgo, 10_000);
  expect(first.length).toBe(10_000);
  expect(first.at(-1)).toEqual([at(10_079), 10_079]);
  for (let call = 0; call < 5; call++) {
    store.addPoint("s", "f", 100_000 + call);
    minute += 1;
    const since = call % 2 ? weekAgo : new Date(0).toISOString();
    const answer = await store.points("s", "f", since, 10_000);
    expect(answer.length).toBe(10_000);
    expect(answer.at(-1)).toEqual([at(minute - 1), 100_000 + call]);
  }
  expect(kept.asked.length).toBe(1);
  // More than it holds is asked of D1 again.
  await store.points("s", "f", new Date(0).toISOString(), 20_000);
  expect(kept.asked.length).toBe(2);
  store.close();
});

test("a course not cut answers any later since, and reads again for an earlier one", async () => {
  const kept = keptFor(100);
  const store = new Store(() => new Date(START + 100 * MINUTE), kept.read);
  const answer = await store.points("s", "f", at(50), 10_000);
  expect(answer.map(([, v]) => v)).toEqual(Array.from({ length: 50 }, (_, i) => 50 + i));
  await store.points("s", "f", at(70), 10_000);
  expect(kept.asked.length).toBe(1);
  const earlier = await store.points("s", "f", at(10), 10_000);
  expect(earlier.length).toBe(90);
  expect(kept.asked.length).toBe(2);
  store.close();
});

test("a course read while its strategy is taken off is not kept", async () => {
  const kept = keptFor(10);
  const store = new Store(() => new Date(START + 10 * MINUTE), kept.read);
  const reading = store.points("s", "f", at(0), 10_000);
  store.dropPoints("s");
  await reading;
  const again = await store.points("s", "f", at(0), 10_000);
  expect(again.length).toBe(10);
  expect(kept.asked.length).toBe(2);
  store.close();
});

test("a figure's points of a minute are sent once it is over, every one of them, however often it calls", () => {
  let second = 0;
  const store = new Store(() => new Date(START + second * 1000));
  const sent: { minute: string; points: [string, number][] }[] = [];
  // A figure said every second, and the frontend called every second and a half.
  for (second = 0; second < 125; second++) {
    store.addPoint("s", "f", second);
    if (second % 3 === 0) {
      store.closeMinutes();
      for (const u of store.takeUploads(100, 1_000_000))
        if (u.kind === "points")
          sent.push(u.data as { minute: string; points: [string, number][] });
      store.uploads("CONFIRMED");
    }
  }
  expect(sent.map((m) => m.minute)).toEqual([at(0).slice(0, 16), at(1).slice(0, 16)]);
  expect(sent[0]!.points).toHaveLength(60);
  expect(sent[0]!.points[59]).toEqual([new Date(START + 59_000).toISOString(), 59]);
  expect(sent[1]!.points[0]).toEqual([at(1), 60]);
  store.close();
});

test("a minute too large for one call goes in parts, every point of it, and nothing waits behind it", () => {
  let ms = 0;
  const store = new Store(() => new Date(START + ms));
  // Values of about eight thousand bytes, three a second for most of a minute.
  for (let i = 0; i < 180; i++) {
    ms = i * 300;
    store.addPoint("s", "f", `${i}:${"x".repeat(8000)}`);
  }
  ms = 61_000;
  store.closeMinutes();
  store.report("engine", { stop: "normal", sealKey: "k", version: "3", owner: [] });
  const sent: number[] = [];
  let points = 0;
  let engine = false;
  for (let call = 0; call < 20 && !engine; call++) {
    for (const u of store.takeUploads(300, 700_000)) {
      const body = JSON.stringify(u);
      sent.push(body.length);
      if (u.kind === "points") points += (u.data as { points: unknown[] }).points.length;
      if (u.kind === "engine") engine = true;
    }
    store.uploads("CONFIRMED");
  }
  expect(Math.max(...sent)).toBeLessThan(200_000);
  expect(points).toBe(180);
  expect(engine).toBe(true);
  store.close();
});

test("a course of large values is given as far as two million characters go, the newest", async () => {
  let ms = 0;
  const store = new Store(() => new Date(START + ms));
  for (let i = 0; i < 1000; i++) {
    ms = i * 60_000;
    store.addPoint("s", "f", `${i}:${"x".repeat(8000)}`);
  }
  const answer = await store.points("s", "f", new Date(0).toISOString(), 10_000);
  const size = JSON.stringify(answer).length;
  expect(size).toBeLessThanOrEqual(2_000_000);
  expect(answer.length).toBeGreaterThan(200);
  expect(String(answer.at(-1)![1]).startsWith("999:")).toBe(true);
  store.close();
});

test("a course cut at what a strategy is given at once is read from D1 once", async () => {
  const kept = keptFor(2000, (m) => `${m}:${"x".repeat(8000)}`);
  const store = new Store(() => new Date(START + 2000 * MINUTE), kept.read);
  const weekAgo = at(0);
  for (let call = 0; call < 5; call++) {
    const answer = await store.points("s", "f", weekAgo, 10_000);
    expect(String(answer.at(-1)![1]).startsWith("1999:")).toBe(true);
  }
  expect(kept.asked.length).toBe(1);
  store.close();
});
