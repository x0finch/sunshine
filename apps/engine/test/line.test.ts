// The engine's line to the frontend: told over it, the engine calls at once and asks seldom by itself;
// without it, it asks as it always did.
import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { LINE } from "@sunshine/shared/link";
import { PACE } from "../src/config.ts";
import { HANGS_AFTER } from "../src/serve.ts";
import { play, SESSION, type Stage } from "./stage.ts";

/** The frontend's end of the line, as a test holds it. */
function hub({ token = SESSION, answers = true } = {}) {
  const open = new Set<ServerWebSocket<unknown>>();
  let taken = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, it) {
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return new Response(null, { status: 401 });
      return it.upgrade(request) ? undefined : new Response(null, { status: 426 });
    },
    websocket: {
      open(ws) {
        taken += 1;
        open.add(ws);
      },
      close: (ws) => void open.delete(ws),
      message(ws, said) {
        if (answers && said === LINE.ping) ws.send(LINE.pong);
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}${LINE.path}`,
    nudge: () => open.forEach((ws) => ws.send(LINE.nudge)),
    drop: () => open.forEach((ws) => ws.close()),
    /** How many lines were ever taken. */
    taken: () => taken,
    stop: () => server.stop(true),
  };
}

/** Counts the signs of life the engine gives from here on. */
function signs(s: Stage): () => number {
  let given = 0;
  s.engine.turned = () => void (given += 1);
  return () => given;
}

const told = hub();
play(
  "on its line it calls when it is told and when it has something to say, and seldom else",
  async (s) => {
    await s.up();
    await s.until(() => s.engine.line.up);
    // What starting up had to say is said, and from then on it rests: it gives its sign of life
    // again and again without calling.
    const alive = signs(s);
    await s.until(() => alive() >= 3);
    const quiet = s.front.calls;
    const rested = alive();
    await s.until(() => alive() >= rested + 12);
    expect(s.front.calls - quiet).toBeLessThanOrEqual(1);
    // Told, it fetches the request at once, and its answer goes back without waiting either.
    const began = performance.now();
    const answered = s.ask("stop", "engine");
    await s.until(() => s.front.requests.length > 0);
    told.nudge();
    expect(await answered).toMatchObject({ ok: true });
    expect(performance.now() - began).toBeLessThan(2500);
    // Without the line it asks by itself again, until it has one anew.
    const before = s.front.calls;
    told.drop();
    await s.until(() => !s.engine.line.up);
    await s.until(() => s.front.calls - before >= 3);
    await s.until(() => s.engine.line.up);
    expect(told.taken()).toBe(2);
    await told.stop();
  },
  { line: told.url, pace: { sync: 0.1, linked: 60, alive: 0.05 } },
);

test("resting, it gives its sign of life well within what the watchdog allows", () => {
  expect(PACE.alive * 2).toBeLessThanOrEqual(HANGS_AFTER / 2);
});

const failing = hub();
play(
  "a frontend that failed once is asked again soon, and the emergency stop is fetched",
  async (s) => {
    await s.up();
    await s.until(() => s.engine.line.up);
    // One call fails while the line stays up.
    s.front.down = true;
    const failed = s.front.calls;
    failing.nudge();
    await s.until(() => s.front.calls > failed);
    s.front.down = false;
    const began = performance.now();
    const stopped = s.ask("stop", "engine");
    await s.until(() => s.front.requests.length > 0);
    failing.nudge();
    expect(await stopped).toMatchObject({ ok: true });
    // Not the minute it rests on its line, and not longer than a failure is waited out.
    expect(performance.now() - began).toBeLessThan(8000);
    await failing.stop();
  },
  { line: failing.url, pace: { sync: 0.1, linked: 60 } },
);

const refused = hub({ token: "another" });
play(
  "a line that is not given to it leaves it asking as before",
  async (s) => {
    await s.open();
    expect(s.engine.line.up).toBe(false);
    expect(refused.taken()).toBe(0);
    await refused.stop();
  },
  { line: refused.url, pace: { linked: 60 } },
);

const silent = hub({ answers: false });
play(
  "a line that answers no more is hung up and asked for again",
  async (s) => {
    await s.up();
    await s.until(() => silent.taken() >= 2);
    await silent.stop();
  },
  { line: silent.url, pace: { ping: 0.2, pong: 0.2 } },
);

play(
  "G2 with the frontend away twelve minutes it keeps its timetable, and every run is sent once after",
  async (s) => {
    await s.trading();
    const ticks = (): number =>
      Number(s.engine.store.get("strategyRun", "trader")?.data.memory.ticks ?? 0);
    const before = ticks();
    const from = s.now().getTime();
    s.front.down = true;
    for (let i = 0; i < 12; i++) {
      const was = ticks();
      s.shift += 60;
      await s.until(() => ticks() > was);
    }
    expect(ticks()).toBe(before + 12);
    const to = s.now().getTime();
    expect(s.front.of("run").filter((r) => r.title === "tick")).toHaveLength(0);
    s.front.down = false;
    // The twelve it ran while the frontend was away; after, the real clock may bring another.
    const away = () =>
      s.front
        .of("run")
        .filter((r) => r.title === "tick" && Date.parse(r.at) > from && Date.parse(r.at) <= to);
    await s.until(() => away().length >= 12, 40);
    await s.until(() => s.engine.store.waitingUploads() < 5);
    expect(away()).toHaveLength(12);
    expect(new Set(away().map((r) => r.at)).size).toBe(12);
  },
);
