// The engine's own storage: a file of its own on the machine's disk, and a figure's course.
import { expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type ReadPoints } from "../src/store/store.ts";

const START = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60_000;
const at = (minute: number) => new Date(START + minute * MINUTE).toISOString();

/** A stand-in for D1 holding a point a minute for so many minutes, newest first as it answers. */
const keptFor = (minutes: number) => {
  const asked: string[] = [];
  const read: ReadPoints = (_strategy, _field, since, most) => {
    asked.push(since);
    const all: [string, number][] = [];
    for (let m = 0; m < minutes; m++) all.push([at(m), m]);
    const after = all.filter(([when]) => when >= since);
    return Promise.resolve(after.slice(-most));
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

test("of a figure's points said in a minute, only the last waits to be sent", async () => {
  let second = 0;
  const store = new Store(() => new Date(START + second * 1000));
  for (const [s, value] of [
    [5, 1],
    [20, 2],
    [50, 3],
    [65, 4],
  ] as const) {
    second = s;
    store.addPoint("s", "f", value);
  }
  const sent = store
    .takeUploads(100, 1_000_000)
    .filter((u) => u.kind === "point")
    .map((u) => (u.data as { value: number }).value);
  expect(sent).toEqual([3, 4]);
  // Every point is still the engine's own.
  const own = await store.points("s", "f", new Date(0).toISOString(), 100);
  expect(own.map(([, value]) => value)).toEqual([1, 2, 3, 4]);
  store.close();
});
