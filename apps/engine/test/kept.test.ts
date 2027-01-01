// What the engine keeps at the frontend, and only there: one engine at a time, a signature an engine
// before was handed is never sent again, its key is worked out from its credential, and what an
// engine before kept on its disk comes over once and as it was.
import { expect, test } from "bun:test";
import { fromBase64Url } from "@sunshine/shared/bytes";
import { seal } from "@sunshine/shared/seal";
import { Seal } from "../src/keys/seal.ts";
import { doer, play, type Stage } from "./stage.ts";

const DONE = { ok: true };

play("an engine that another started after does nothing more, and keeps quiet", async (s) => {
  await s.trading();
  // Another engine starts: the frontend takes nothing of this one from now on.
  s.front.generation += 1;
  s.engine.runs.write("trader", "info", "接手之后的一行");
  await s.until(() => s.engine.store.generation < s.front.generation && stopped(s));
  const calls = s.front.calls;
  // Its tick is due meanwhile, as a tick came every second before: it does not come.
  s.shift += 120;
  await Bun.sleep(2000);
  expect(s.front.calls).toBe(calls);
  expect(s.front.log).not.toContain("接手之后的一行");
});
const stopped = (s: { engine: { store: { all: (m: "order") => unknown } } }): boolean => {
  try {
    s.engine.store.all("order");
    return false;
  } catch {
    return true;
  }
};

play("a signature handed to an engine before this one is looked up, never sent", async (s) => {
  await s.trading();
  const o = await s.buy();
  const [request, assertion, sealed] = await s.signature(o);
  s.front.handBefore(request.id as string);
  s.front.requests.push({ request, assertion, sealed });
  await s.order("checking");
  expect(s.okx.sent).toHaveLength(0);
  // Not found once its signature can no longer be accepted: the owner is asked to sign again.
  s.shift += 36;
  const again = await s.order("resign");
  expect(s.okx.sent).toHaveLength(0);
  const signed = await s.sign(again);
  expect(signed).toMatchObject(DONE);
  await s.order("filled");
  expect(s.okx.sent).toHaveLength(1);
});

test("the key is the credential's own: the same for it, another for another", async () => {
  const token = "a".repeat(64);
  const one = Seal.of(token);
  expect(Seal.of(token).public).toBe(one.public);
  expect(fromBase64Url(one.public)).toHaveLength(65);
  const other = Seal.of("b".repeat(64));
  expect(other.public).not.toBe(one.public);
  const bound = new Uint8Array([1, 2, 3]);
  const sealed = await seal(one.public, { secret: "x" }, bound);
  const opened = await one.open(sealed, bound);
  expect(opened).toEqual({ secret: "x" });
  await expect(other.open(sealed, bound)).rejects.toThrow();
});

/** An order signed and sent, and the power gone before the frontend heard that it was: what the
 * frontend kept is all the next engine has. `kept`: what of the request reached it. */
async function cutWhileSent(s: Stage, kept: "command" | "nothing") {
  let sends = 0;
  const reached = Promise.withResolvers<void>();
  s.onOrder(async (go) => {
    sends++;
    if (sends > 1) return go();
    // Nothing more reaches the frontend from here on.
    s.front.down = true;
    const sent = await go();
    reached.resolve();
    return sent;
  });
  await s.trading();
  const o = await s.buy();
  const [request, assertion, sealed] = await s.signature(o);
  const id = request.id as string;
  // The work on it waits until the frontend has the request as taken, as when a call went out
  // while the strategy was asked about the order.
  const desk = s.engine.desk;
  const act = desk.act.bind(desk);
  desk.act = async (...given) => {
    await s.until(() => s.front.kept.has(`command/${id}`));
    return act(...given);
  };
  s.front.requests.push({ request, assertion, sealed });
  await reached.promise;
  await s.crash();
  expect(s.front.kept.get(`order/${o.id}`)?.thing.state).toBe("waiting");
  if (kept === "nothing") s.front.kept.delete(`command/${id}`);
  s.front.down = false;
  return { o, id, sends: () => sends };
}

play(
  "an order sent as the power went is sent once though the frontend had the request taken",
  async (s) => {
    const { o, sends } = await cutWhileSent(s, "command");
    await s.up();
    await s.until(() => s.front.find("order", o.id)?.state === "filled");
    expect(sends()).toBe(1);
    expect(s.okx.sent).toHaveLength(1);
  },
);

play(
  "an order sent as the power went is looked up, not signed again, once its deadline passed",
  async (s) => {
    const { o, id, sends } = await cutWhileSent(s, "nothing");
    // Too late to be handed again: the engine that starts finds it all the same.
    s.front.late.add(id);
    await s.up();
    await s.until(() => s.front.find("order", o.id)?.state === "filled");
    expect(sends()).toBe(1);
    expect(s.okx.sent).toHaveLength(1);
  },
);

play(
  "a figure's course is read from the frontend once, and what comes after is added to it",
  async (s) => {
    const on = `{ buy(state, { size }) { state.funds = size; } }`;
    const look = `(await ctx.history("funds", new Date(0))).map((p) => p.value)`;
    await s.trading(doer({ on, look }));
    await s.minutes(2);
    await s.press("look");
    await s.logged("got [0.02]");
    const asked = s.front.pointsAsked;
    await s.press("buy", { size: 2 });
    await s.press("look");
    await s.logged("got [0.02,2]");
    await s.press("look");
    // Asked again and again, it asks D1 nothing more.
    expect(s.front.pointsAsked).toBe(asked);
    // After a restart it is read once more.
    await s.crash();
    await s.up();
    // Pressed once it runs again.
    for (let answered = await s.press("look"); !answered.ok; answered = await s.press("look"))
      await Bun.sleep(200);
    await s.until(() => s.front.pointsAsked > asked);
    await s.press("look");
    expect(s.front.pointsAsked).toBe(asked + 1);
  },
);
