// When the frontend is told how a strategy stands, by itself: no strategy runs here.
import { expect, test } from "bun:test";
import { LOOKS } from "@sunshine/shared/link";
import { Telling, type Told } from "../src/runs/telling.ts";

const PATIENCE = 30 * 60_000;
const MINUTE = 60_000;
const as = (words: string, figures: string) => ({ words, figures });
/** One that said "a" with the figure 1 at the time 0. */
function told(): Telling {
  const t = new Telling(PATIENCE);
  expect(t.due("s", as("a", "1"), "moved", 0)).toBe(true);
  t.said("s", as("a", "1"), 0);
  return t;
}
const due = (how: Told, words: string, figures: string, at: number): boolean =>
  told().due("s", as(words, figures), how, at);

test("what was never said is said, and what something happened for, whatever it is", () => {
  expect(new Telling(PATIENCE).due("s", as("a", "1"), "glanced", 0)).toBe(true);
  expect(due("now", "a", "1", 1)).toBe(true);
});

test("other words are said at once, however it is asked", () => {
  for (const how of ["moved", "asked", "glanced"] as const)
    expect(due(how, "b", "1", 1)).toBe(true);
});

test("after a call the clock asked for, other figures wait until the last are old enough", () => {
  expect(due("moved", "a", "2", PATIENCE - 1)).toBe(false);
  expect(due("moved", "a", "2", PATIENCE)).toBe(true);
  // The same again is never said for the clock alone.
  expect(due("moved", "a", "1", 10 * PATIENCE)).toBe(false);
});

test("to who looks, other figures at once, and the same once in a while", () => {
  expect(due("asked", "a", "2", 1)).toBe(true);
  expect(due("asked", "a", "1", LOOKS.sayAnywayMs - 1)).toBe(false);
  expect(due("asked", "a", "1", LOOKS.sayAnywayMs)).toBe(true);
});

test("to who reads a list, other figures and nothing else", () => {
  expect(due("glanced", "a", "2", 1)).toBe(true);
  expect(due("glanced", "a", "1", 100 * MINUTE)).toBe(false);
});

test("a page that asks as often as it does is answered each time", () => {
  // Asked for again only once what is stored is this old, by when the engine says it anyway.
  expect(LOOKS.sayAnywayMs).toBeLessThan(LOOKS.askAfterMs);
  expect(due("asked", "a", "1", LOOKS.askAfterMs)).toBe(true);
});

test("what waits goes with what is next said, the latest of each figure, and then no more", () => {
  const t = told();
  t.figure("s", "funds", "t1", 1);
  t.figure("s", "funds", "t2", 2);
  t.result("s", "s@3");
  const waited = t.said("s", as("a", "2"), MINUTE);
  expect([...waited.figures]).toEqual([["funds", { at: "t2", value: 2 }]]);
  expect(waited.version).toBe("s@3");
  expect(t.said("s", as("a", "3"), 2 * MINUTE)).toEqual({ figures: new Map(), version: null });
  // Of one strategy alone.
  t.figure("other", "funds", "t3", 3);
  expect(t.said("s", as("a", "4"), 3 * MINUTE).figures.size).toBe(0);
});
