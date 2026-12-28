// What the store says of a change, and to whom.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import type { Order } from "../src/things.ts";
import { besides, scene } from "./made.ts";
import { play, temporary, trader } from "./stage.ts";

const AT = new Date("2026-01-01T00:00:00Z");
/** A store of its own, whose moves are made by no engine. */
function apart(name: string, work: (store: Store) => void): void {
  const played = scene();
  test(name, () => {
    played();
    const store = new Store(join(temporary(), "db"), () => AT);
    besides.on = true;
    try {
      work(store);
    } finally {
      besides.on = false;
      store.close();
    }
  });
}
const alert = (store: Store, id: string): void =>
  store.report("log", { strategy: id, version: "", at: "", level: "info", text: id });
const logs = (store: Store): string[] =>
  store.takeUploads(100, 1e6).flatMap((u) => (u.kind === "log" ? [u.data.text] : []));

apart("whoever listens hears of every change once, from what to what", (store) => {
  const heard: unknown[] = [];
  store.bus.on("opens_switch", "one", ({ thing, event, from }) =>
    heard.push([thing.id, event, from, thing.state, thing.data.by]),
  );
  const it = store.create("opens_switch", "a", {});
  store.move(it, "PAUSE", {}, { by: "owner" });
  // Nothing comes of it, so there is nothing to say.
  store.move(it, "PAUSE", {}, { by: "strategy" });
  store.create("strategy_health", "a", {});
  expect(heard).toEqual([
    ["a", "CREATED", "", "open", undefined],
    ["a", "PAUSE", "open", "paused", "owner"],
  ]);
});

apart("one that fails stops neither the change nor the others, and leaves nothing", (store) => {
  store.bus.on("opens_switch", "broken", ({ thing }) => {
    alert(store, "broken");
    const health = store.create("strategy_health", thing.id, {});
    store.move(health, "FAILED");
    throw new Error("said by the test");
  });
  store.bus.on("strategy_health", "nested", () => alert(store, "nested"));
  store.bus.on("opens_switch", "whole", () => alert(store, "whole"));
  store.create("opens_switch", "a", {});
  expect(store.get("opens_switch", "a")?.state).toBe("open");
  expect(store.get("strategy_health", "a")).toBeNull();
  expect(logs(store)).toEqual(["whole"]);
});

apart("what follows counts with the change or not at all", (store) => {
  const done: string[] = [];
  store.bus.on("opens_switch", "within", () => alert(store, "within"));
  store.bus.after("opens_switch", "after", ({ thing, event }) => {
    // It is stored for good by now.
    expect(store.get("opens_switch", thing.id)).not.toBeNull();
    done.push(event);
  });
  const turnedDown = (): void =>
    store.tx(() => {
      store.create("opens_switch", "a", {});
      throw new Error("said by the test");
    });
  expect(turnedDown).toThrow("said by the test");
  expect([logs(store), done]).toEqual([[], []]);
  store.tx(() => {
    const it = store.create("opens_switch", "a", {});
    store.move(it, "PAUSE");
    expect(done).toEqual([]);
  });
  expect(logs(store)).toEqual(["within", "within"]);
  expect(done).toEqual(["CREATED", "PAUSE"]);
});

play("an order goes on although nobody can be told of it", async (s) => {
  await s.trading();
  s.engine.notices.say = () => {
    throw new Error("said by the test");
  };
  const o = await s.buy();
  expect(await s.sign(o)).toMatchObject({ ok: true });
  await s.order("filled");
  await s.until(() => s.trader.report.status === "holding");
  expect(s.okx.sent).toHaveLength(1);
});

play("a strategy that pauses itself hears of the order it takes back", async (s) => {
  const code = `
does.idle = (state, action, ctx) => ctx.okx.pauseOpens("看不清行情");
`;
  const files = trader({ code });
  const manifest = JSON.parse(files["manifest.json"]!) as { actions: Record<string, object> };
  manifest.actions.idle = { label: "idle" };
  await s.trading({ ...files, "manifest.json": JSON.stringify(manifest) });
  const o = await s.buy();
  expect(await s.press("idle")).toMatchObject({ ok: true });
  expect((await s.order("void")).note).toBe("策略暂停了开仓");
  await s.until(() => s.trader.report.ended.length);
  expect(s.trader).toMatchObject({ opens: "paused", report: { ended: [[o.id, "void"]] } });
  await s.told("试单 自己暂停了开仓\n要继续，请在它的页面恢复开仓");
});

play("an order that is not found is asked for ever more seldom", async (s) => {
  await s.trading();
  s.okx.mode = "lost_absent";
  const o = await s.buy();
  const asked: number[] = [];
  const { http } = s;
  s.http = (url, init) => {
    if (String(url).includes("/api/v5/trade/order?")) asked.push(performance.now());
    return http(url, init);
  };
  await s.crash();
  await s.up();
  expect(await s.sign(o as Order)).toMatchObject({ ok: true });
  await s.until(() => asked.length >= 4);
  const gaps = asked.slice(1).map((at, n) => at - asked[n]!);
  expect(gaps[1]!).toBeGreaterThan(gaps[0]! * 1.5);
  expect(gaps[2]!).toBeGreaterThan(gaps[1]! * 1.5);
});
