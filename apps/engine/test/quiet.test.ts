// What the engine says of a strategy that is called every second while nothing happens: its words at
// once, its figures seldom, and all of it when somebody looks.
import { expect } from "bun:test";
import { doer, play, type Stage } from "./stage.ts";

/** Its figures are others with every call; the third says something in words. */
const COUNTS = doer({
  on: `{
    tick(state) {
      state.ticks = (state.ticks ?? 0) + 1;
      state.funds = 0.02 + state.ticks / 1000;
      if (state.ticks === 3) state.note = "第三次";
    },
  }`,
});
const ticks = (s: Stage): number => s.trader.report.ticks as number;
const points = (s: Stage): number => s.front.of("metric").length;

play(
  "figures that only move are said seldom; words at once, and all of it to who looks",
  async (s) => {
    await s.open();
    await s.done(s.approve(await s.submit(COUNTS)));
    await s.until(() => s.trader?.state === "running");
    // In words: said with the call that changed them, figures and all.
    await s.until(() => s.trader.overview.some((o: { value: unknown }) => o.value === "第三次"));
    const said = ticks(s);
    const drawn = points(s);
    expect(said).toBe(3);
    // Called three times more, it has other figures and says none of them.
    await Bun.sleep(3200);
    expect(ticks(s)).toBe(said);
    expect(points(s)).toBe(drawn);
    // Somebody looks: how it stands now, and the figure whose course is kept with it.
    s.engine.runs.show("trader", "asked");
    await s.until(() => ticks(s) > said + 2);
    expect(points(s)).toBe(drawn + 1);
    // Somebody reads a list it is on: said too, as it is another by now.
    const read = ticks(s);
    await Bun.sleep(1200);
    s.engine.runs.show("trader", "glanced");
    await s.until(() => ticks(s) > read);
    // Something happens: told at once.
    const before = ticks(s);
    await Bun.sleep(1200);
    await s.done(s.press("look"));
    await s.until(() => ticks(s) > before);
  },
  { pace: { figures: 3600 } },
);

play("one that says the same again and again is said once", async (s) => {
  await s.open();
  await s.done(s.approve(await s.submit(doer({ on: "{ tick() {} }" }))));
  await s.until(() => s.trader?.state === "running");
  await Bun.sleep(600);
  const said = s.front.of("strategy").length;
  await Bun.sleep(2500);
  expect(s.front.of("strategy").length).toBe(said);
  // Read on a list, it has nothing to add.
  s.engine.runs.show("trader", "glanced");
  await Bun.sleep(400);
  expect(s.front.of("strategy").length).toBe(said);
});
