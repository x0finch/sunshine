// The engine's line to the frontend: told over it, the engine calls at once and asks seldom by itself;
// without it, it asks as it always did.
import { expect } from "bun:test";
import type { ServerWebSocket } from "bun";
import { LINE } from "@sunshine/shared/link";
import { play } from "./stage.ts";

/** The frontend's end of the line, as a test holds it. */
function hub({ token = "engine-token", answers = true } = {}) {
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

const told = hub();
play(
  "on its line it calls when it is told and when it has something to say, and seldom else",
  async (s) => {
    await s.up();
    await s.until(() => s.engine.line.up);
    // What starting up had to say is said.
    await Bun.sleep(700);
    const quiet = s.front.calls;
    await Bun.sleep(1500);
    expect(s.front.calls - quiet).toBeLessThanOrEqual(1);
    // Told, it fetches the request at once, and its answer goes back without waiting either.
    const began = performance.now();
    const answered = s.ask("stop", "engine");
    await Bun.sleep(50);
    told.nudge();
    expect(await answered).toMatchObject({ ok: true });
    expect(performance.now() - began).toBeLessThan(2500);
    // Without the line it asks by itself again, until it has one anew.
    const before = s.front.calls;
    told.drop();
    await s.until(() => !s.engine.line.up);
    await Bun.sleep(450);
    expect(s.front.calls - before).toBeGreaterThanOrEqual(3);
    await s.until(() => s.engine.line.up);
    expect(told.taken()).toBe(2);
    await told.stop();
  },
  { line: told.url, pace: { sync: 0.1, linked: 6 } },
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
