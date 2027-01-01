// Timed actions through the whole engine: what a strategy sets for itself, across a restart, a new
// version and 刷新. The clock is put forward; a tick every second has the engine look at it.
import { expect } from "bun:test";
import { doer, play, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };
const report = (s: Stage): Json => s.trader.report as Json;
const count = (s: Stage, name: string): number => report(s)[name] ?? 0;

const ON = `{
  open(state, _, ctx) { ctx.cron("watch", "* * * * *"); },
  close(state, _, ctx) { ctx.cron("watch", null); },
  later(state, _, ctx) { ctx.cron("retry", new Date(ctx.now.getTime() + 60_000)); },
  async wrong(state, _, ctx) {
    state.note = "不该留下";
    await ctx.okx.proposeOrder({ kind: "open", order: { instrument: INSTRUMENT, side: "buy", size: "1", price: "0.05" }, why: "测试", minutes: 10 });
    ctx.cron("wacth", "* * * * *");
  },
  watch(state) { state.watched = (state.watched ?? 0) + 1; },
  retry(state) { state.retried = (state.retried ?? 0) + 1; },
  check(state) { state.checked = (state.checked ?? 0) + 1; },
  daily(state) { state.dailies = (state.dailies ?? 0) + 1; },
  boom() { throw new Error("这一次坏了"); },
}`;
const timed = (more: Json = {}) =>
  doer({
    on: ON,
    actions: {
      tick: { every: "1s" },
      watch: { title: "盯持仓", cron: null },
      retry: { cron: null },
      ...{ open: { label: "开" }, close: { label: "关" }, later: { label: "稍后" } },
      wrong: { label: "错" },
      ...more,
    },
  });
/** A few ticks go by, so the engine has looked at its clock since. */
const ticks = async (s: Stage, n = 3): Promise<void> => {
  const before = count(s, "ticks");
  await s.until(() => count(s, "ticks") >= before + n);
};
const minutes = (s: Stage, n: number): void => void (s.shift += n * 60);
/** Starts it two seconds into a minute: a scene is over long before the real clock turns the next
 * one, so what comes every minute comes only when the scene puts the clock forward. */
async function start(s: Stage, files: ReturnType<typeof doer>): Promise<void> {
  const into = (s.now().getTime() % 60_000) / 1000;
  s.shift -= into - 2;
  await s.trading(files);
}

play("T2 the strategy sets how often one comes while it runs, and stops it", async (s) => {
  await start(s, timed());
  minutes(s, 2);
  await ticks(s);
  // Null in the manifest: it does not come until the strategy sets it.
  expect(count(s, "watched")).toBe(0);
  expect(await s.press("open")).toMatchObject(DONE);
  minutes(s, 1);
  await s.until(() => count(s, "watched") === 1);
  minutes(s, 1);
  await s.until(() => count(s, "watched") === 2);
  expect(await s.press("close")).toMatchObject(DONE);
  minutes(s, 3);
  await ticks(s);
  expect(count(s, "watched")).toBe(2);
});

play("T3 one moment the strategy sets comes once", async (s) => {
  await start(s, timed());
  expect(await s.press("later")).toMatchObject(DONE);
  await ticks(s);
  expect(count(s, "retried")).toBe(0);
  minutes(s, 1);
  await s.until(() => count(s, "retried") === 1);
  minutes(s, 5);
  await ticks(s);
  expect(count(s, "retried")).toBe(1);
});

play("T4 a time its manifest does not have undoes all of that call, and it goes on", async (s) => {
  await start(s, timed());
  const answer = await s.press("wrong");
  expect(answer.ok).toBe(false);
  await s.logged("manifest 里没有叫 “wacth” 的定时 action");
  expect(report(s).note).not.toBe("不该留下");
  expect(s.front.ids("order")).toEqual([]);
  await ticks(s);
  expect(s.trader.state).toBe("running");
});

play(
  "T5 what it set stays across a restart, and what was missed meanwhile comes once",
  async (s) => {
    await start(s, timed());
    await s.press("open");
    minutes(s, 1);
    await s.until(() => count(s, "watched") === 1);
    await s.crash();
    minutes(s, 15);
    await s.up();
    await s.until(() => count(s, "watched") === 2);
    await ticks(s);
    expect(count(s, "watched")).toBe(2);
    minutes(s, 1);
    await s.until(() => count(s, "watched") === 3);
  },
);

play("T6 a new version starts from its own manifest, and so does one put on again", async (s) => {
  await start(s, timed());
  await s.press("open");
  minutes(s, 1);
  await s.until(() => count(s, "watched") === 1);
  await s.put(timed({ watch: { title: "看持仓", cron: null } }));
  minutes(s, 2);
  await ticks(s);
  expect(count(s, "watched")).toBe(1);
  await s.press("open");
  expect(await s.command("takeOff")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "off");
  minutes(s, 2);
  expect(await s.command("start")).toMatchObject(DONE);
  await s.until(() => s.trader.state === "running");
  minutes(s, 2);
  await ticks(s);
  expect(count(s, "watched")).toBe(1);
});

play("T1 one whose code raises comes at its next time, not again at once", async (s) => {
  await start(s, timed({ boom: { cron: "* * * * *" } }));
  const fell = (): number => s.front.log.filter((t) => t.includes("这一次坏了")).length;
  minutes(s, 1);
  await s.until(() => fell() === 1);
  await ticks(s, 5);
  expect(fell()).toBe(1);
  minutes(s, 1);
  await s.until(() => fell() === 2);
});

play("T8 刷新 sends what is marked for it, and not what comes at its hour", async (s) => {
  const marked = { check: { cron: "0 9 * * *", refresh: true }, daily: { cron: "0 0 * * *" } };
  await start(s, timed(marked));
  expect(await s.command("callNow")).toMatchObject(DONE);
  await s.until(() => count(s, "checked") === 1);
  expect(count(s, "dailies")).toBe(0);
  // Nothing marked, and nothing that comes every so often: there is nothing to send.
  await s.put(
    doer({ on: ON, actions: { daily: { cron: "0 0 * * *" }, later: { label: "稍后" } } }),
  );
  expect(await s.command("callNow")).toMatchObject({
    ok: false,
    text: "它没有定时去做的事，没有可以刷新的",
  });
});
