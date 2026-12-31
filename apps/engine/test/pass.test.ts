// The engine's session with the frontend: asked for once with its credential, and again when the
// frontend takes it no more.
import { expect } from "bun:test";
import { play } from "./stage.ts";

play("it shows its credential once, and calls with the session it is given", async (s) => {
  await s.open();
  const before = s.front.calls;
  await s.until(() => s.front.calls >= before + 5);
  expect(s.front.sessions).toBe(1);
  expect(s.front.authorized).toBe(true);
  expect(s.engine.pass.state).toBe("held");
});

play("turned away, it shows its credential again and goes on", async (s) => {
  await s.open();
  s.front.over = true;
  await s.until(() => s.front.sessions === 2);
  // What it had to say meanwhile is said with the new one.
  const answered = s.ask("stop", "engine");
  expect(await answered).toMatchObject({ ok: true });
  expect(s.front.authorized).toBe(true);
});

play("a frontend that is down gives none, and is asked again once it is back", async (s) => {
  s.front.down = true;
  // It starts once the frontend has what it kept.
  const started = s.up();
  await s.until(() => s.front.sessions >= 2);
  expect(s.engine.pass.state).not.toBe("held");
  s.front.down = false;
  await started;
  await s.until(() => s.engine.pass.state === "held");
  const calls = s.front.calls;
  await s.until(() => s.front.calls > calls);
});

play(
  "a frontend from before sessions is called with the credential, and asked again once it gives them",
  async (s) => {
    s.front.old = true;
    await s.open();
    const answered = s.ask("stop", "engine");
    expect(await answered).toMatchObject({ ok: true });
    expect(s.front.authorized).toBe(true);
    expect(s.engine.pass.state).toBe("none");
    // Put forward again, it gives a session, and the engine calls with that.
    s.front.old = false;
    await s.until(() => s.engine.pass.state === "held");
    const calls = s.front.calls;
    await s.until(() => s.front.calls > calls + 2);
    expect(s.front.authorized).toBe(true);
  },
);
