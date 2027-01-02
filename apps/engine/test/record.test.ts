// What is kept of a call stays within bounds, and says what it left out (V6), and why a call failed
// is always its last step (V5).
import { expect, test } from "bun:test";
import { ANSWERS, Recording } from "../src/runs/record.ts";

const recording = () =>
  new Recording("t", "t@1", "看", "你按了 看", new Date("2027-01-01T00:00:00Z"));

test("V6 a long answer keeps its start and counts the rest, and all answers share a budget", () => {
  const r = recording();
  const long = "x".repeat(5_000);
  for (let i = 0; i < 40; i++) r.read("okx.readMarket", { i }, long, true, 3);
  const [, first] = r.ended("done").steps as [
    unknown,
    { reads: { answer: string; cut: number }[]; left: number },
  ];
  // The answer is JSON: its quotes count.
  expect(first.reads[0]!.answer).toHaveLength(600);
  expect(first.reads[0]!.cut).toBe(5_002 - 600);
  expect(first.reads).toHaveLength(20);
  expect(first.left).toBe(20);
  const kept = first.reads.reduce((all, x) => all + x.answer.length, 0);
  expect(kept).toBeLessThanOrEqual(ANSWERS);
  expect(first.reads.at(-1)!.cut).toBe(5_002 - first.reads.at(-1)!.answer.length);
});

test("V6 at most 100 reads are kept in all; the rest are counted", () => {
  const r = recording();
  // Seven tools, 25 reads each in a row: 20 of a tool are kept until 100 are, then none.
  for (let i = 0; i < 175; i++) r.read(`okx.tool${Math.floor(i / 25)}`, {}, 1, true, 1);
  const reads = r.ended("done").steps.filter((s) => s.kind === "read") as {
    reads: unknown[];
    left: number;
  }[];
  expect(reads.reduce((n, s) => n + s.reads.length, 0)).toBe(100);
  expect(reads.reduce((n, s) => n + s.reads.length + s.left, 0)).toBe(175);
});

test("V5 why it failed is its last step, also when there was no room left", () => {
  const r = recording();
  for (let i = 0; i < 60; i++) r.heard(["log", `第 ${i} 行`]);
  const run = r.ended("failed", "算错了");
  expect(run.steps).toHaveLength(40);
  expect(run.steps.at(-1)).toEqual({ kind: "error", text: "算错了" });
  // 61 steps: 21 found no room, and one more gave way to why it failed.
  expect(run.left).toBe(22);
  expect(run.last).toBe("算错了");
});
