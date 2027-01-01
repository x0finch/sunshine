// What the engine says of a strategy that is called every minute while nothing happens: its words at
// once, its figures seldom, and all of it when somebody looks.
import { expect } from "bun:test";
import { doer, play, type Stage } from "./stage.ts";

/** Its figures are others with every call, and each call writes a line of its log, which goes its own
 * way at once: by it a scene knows how often it was called. The third says something in words. */
const COUNTS = doer({
  on: `{
    tick(state, action, ctx) {
      state.ticks = (state.ticks ?? 0) + 1;
      state.funds = 0.02 + state.ticks / 1000;
      if (state.ticks === 3) state.note = "第三次";
      ctx.log("called " + state.ticks);
    },
  }`,
});
/** Called and nothing is another. */
const SAME = doer({ on: `{ tick(state, action, ctx) { state.n = 1; ctx.log("called"); } }` });
const said = (s: Stage): number => s.trader.report.ticks as number;
const points = (s: Stage): number => s.front.of("metric").length;
const calls = (s: Stage): number => s.front.log.filter((t) => t.startsWith("called")).length;
/** Puts the clock forward a minute at a time until it was called so many times more. What it said of
 * them by then is at the frontend too: it is sent in the order it was said. */
const called = async (s: Stage, more: number): Promise<void> => {
  for (let i = 0; i < more; i++) {
    const from = calls(s);
    s.shift += 60;
    await s.until(() => calls(s) > from);
  }
};
const running = async (s: Stage, files: ReturnType<typeof doer>): Promise<void> => {
  await s.open();
  await s.done(s.approve(await s.submit(files)));
  await s.until(() => s.trader?.state === "running");
};

play(
  "figures that only move are said seldom; words at once, and all of it to who looks",
  async (s) => {
    await running(s, COUNTS);
    await called(s, 3);
    // In words: said with the call that changed them, figures and all.
    await s.until(() => s.trader.overview.some((o: { value: unknown }) => o.value === "第三次"));
    const drawn = points(s);
    expect(said(s)).toBe(3);
    // Called three times more, it has other figures and says none of them.
    await called(s, 3);
    expect(said(s)).toBe(3);
    expect(points(s)).toBe(drawn);
    // Somebody looks: how it stands now, and the figure whose course is kept with it.
    s.engine.runs.show("trader", "asked");
    await s.until(() => said(s) >= 6);
    expect(points(s)).toBe(drawn + 1);
    // Somebody reads a list it is on: said too, as it is another by now.
    const read = said(s);
    await called(s, 1);
    s.engine.runs.show("trader", "glanced");
    await s.until(() => said(s) > read);
    // Something happens: told at once.
    const before = said(s);
    await called(s, 1);
    await s.done(s.press("look"));
    await s.until(() => said(s) > before);
  },
  { pace: { figures: 3600 } },
);

play("one that says the same again and again is said once", async (s) => {
  await running(s, SAME);
  await called(s, 2);
  const told = s.front.of("strategy").length;
  await called(s, 3);
  expect(s.front.of("strategy").length).toBe(told);
  // Read on a list, it has nothing to add.
  s.engine.runs.show("trader", "glanced");
  await called(s, 2);
  expect(s.front.of("strategy").length).toBe(told);
});
