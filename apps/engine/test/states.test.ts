// The turns a state seldom takes: each is played as it would come about, and what the owner, the
// strategy and the venue see of it is what counts.
import type { Message } from "@sunshine/shared/records";
import { expect } from "bun:test";
import { play, trader, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };
const never = (reached: () => void) => (): Promise<never> => {
  reached();
  return new Promise(() => {});
};
const became = (s: Stage, state: string): Promise<unknown> =>
  s.until(() => s.trader.state === state, 40);

/** An order whose first request never arrived, once the engine is sure of it. */
async function toResign(s: Stage): Promise<Json> {
  s.okx.mode = "lost_absent";
  await s.sign(await s.buy());
  await s.order("checking");
  s.shift += 36;
  const o = await s.order("resign");
  s.okx.mode = "fill";
  return o;
}

// Orders.

const endings: Record<string, (s: Stage, o: Json) => Promise<unknown>> = {
  async reject(s, o) {
    expect(await s.ask("reject_order", o.id)).toMatchObject(DONE);
    await s.order("rejected");
  },
  async expire(s) {
    s.shift += 600;
    await s.order("void");
  },
  async withdraw(s) {
    expect(await s.command("pause_open")).toMatchObject(DONE);
    await s.order("void");
  },
  async refuse(s, o) {
    expect(await s.ask("stop", "engine")).toMatchObject(DONE);
    expect((await s.sign(o)).text).toContain("紧急停止");
    expect((await s.order("resign")).note).toContain("紧急停止");
  },
};
for (const [how, ending] of Object.entries(endings))
  play(`an order to sign again can still come to nothing: ${how}`, async (s) => {
    await s.trading();
    const o = await toResign(s);
    const sent = s.okx.sent.length;
    await ending(s, o);
    expect(s.okx.sent).toHaveLength(sent);
  });

play("no answer and a canceled order asks for nothing", async (s) => {
  await s.trading();
  s.okx.mode = "lost_unfilled";
  s.okx.lookups_fail = true;
  await s.sign(await s.buy());
  await s.order("checking");
  // A failed look is not an answer: it goes on looking.
  const seen = s.okx.looked;
  await s.until(() => s.okx.looked >= seen + 3);
  await s.order("checking");
  s.okx.lookups_fail = false;
  await s.order("unfilled");
  expect(s.okx.sent).toHaveLength(1);
  await s.told("没有成交");
});

play("the emergency stop during sending looks up what may have arrived", async (s) => {
  await s.trading();
  const o = await s.buy();
  const venue = s.engine.venues.okx;
  const real = venue.submitOrder.bind(venue);
  const [reached, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  venue.submitOrder = async (...args) => {
    reached.resolve();
    await go.promise;
    return real(...args);
  };
  const signed = s.sign(o);
  await reached.promise;
  expect(await s.ask("stop", "engine")).toMatchObject(DONE);
  await s.order("checking");
  go.resolve();
  expect(await signed).toMatchObject(DONE);
  expect((await s.order("filled")).note).toBe("");
  expect(s.okx.sent).toHaveLength(1);
});

play("the engine dies before it knows of the fill", async (s) => {
  await s.trading();
  s.okx.lookups_fail = true;
  await s.sign(await s.buy());
  await s.order("sent");
  await s.crash();
  s.okx.lookups_fail = false;
  await s.up();
  await s.order("filled");
  expect(s.okx.sent).toHaveLength(1);
});

play("opening goes on after a pause", async (s) => {
  await s.trading();
  const o = await s.buy();
  expect(await s.command("pause_open")).toMatchObject(DONE);
  await s.order("void");
  expect((await s.command("pause_open")).text).toContain("已经");
  expect(await s.command("resume_open")).toMatchObject(DONE);
  await s.until(() => s.trader.opens === "open");
  expect((await s.buy()).id).not.toBe(o.id);
});

// Versions.

play("a version rejected never runs", async (s) => {
  await s.trading();
  const id = await s.submit(trader({ code: "\n// 2\n" }));
  await s.until(() => s.front.find("version", id)?.state === "submitted");
  expect(await s.ask("reject_version", id)).toMatchObject(DONE);
  await s.until(() => s.front.record("version", id).state === "rejected");
  expect((await s.approve(id)).text).toContain("已拒绝");
  expect((await s.ask("reject_version", id)).text).toContain("已拒绝");
  expect(s.trader.version).toBe("trader@1");
});

play("no way back to a version that cannot go on from here", async (s) => {
  await s.trading();
  const states = {
    initial: "idle",
    labels: { idle: "空闲", done: "完成" },
    transitions: [{ from: ["idle"], on: "bought", to: "done" }],
  };
  const id = await s.submit(trader({ states, carries: { flat: "idle", holding: "done" } }));
  await s.done(s.approve(id));
  await became(s, "running");
  expect((await s.approve("trader@1", "roll_back")).text).toContain("怎么接着");
  expect(s.front.record("version", "trader@1").state).toBe("retired");
  expect(s.trader.version).toBe(id);
});

// A strategy's process.

const starting = (work: string): Json => ({
  code: `\nStrategy.prototype.start = async () => { ${work} };\n`,
});
const SLOW = "await new Promise((done) => setTimeout(done, 20_000));";

const meanwhile: Record<string, (s: Stage, when: string) => Promise<unknown>> = {
  async "a new version"(s) {
    await s.done(s.approve(await s.submit(trader({ code: "\n// good\n" }))));
    await became(s, "running");
  },
  async "taken off"(s) {
    expect(await s.command("take_off")).toMatchObject(DONE);
    await became(s, "off");
    await Bun.sleep(3000);
    expect(s.trader.state).toBe("off");
  },
  async "the engine dies"(s, when) {
    await s.crash();
    await s.up();
    // It never comes up by itself; the way back to the version before does.
    if (when === "starting") await s.done(s.approve("trader@1", "roll_back"));
    await became(s, "running");
  },
};
for (const when of ["starting", "restarting"])
  for (const [what, happens] of Object.entries(meanwhile))
    play(`while a strategy is ${when}: ${what}`, async (s) => {
      await s.trading();
      if (when === "starting") await s.done(s.approve(await s.submit(trader(starting(SLOW)))));
      else await s.askAndGo("exit");
      await became(s, when);
      await happens(s, when);
    });

for (const fault of ["process.exit(3)", "for (;;);", "await new Promise(() => {})"])
  play(
    `a strategy that cannot start is said and tried again: ${fault}`,
    async (s) => {
      await s.trading();
      await s.done(s.approve(await s.submit(trader(starting(fault)))));
      await s.told("挂了");
      // Up to fall again: it is tried more than once.
      const falls = (): number =>
        s.front.of("transition").filter((t) => t.id === "trader" && t.to === "restarting").length;
      await s.until(() => falls() >= 2, 40);
      // The way back is open all the same.
      await s.done(s.approve("trader@1", "roll_back"));
      await became(s, "running");
    },
    { pace: { call: 2 } },
  );

play(
  "a strategy that hangs is ended and started again",
  async (s) => {
    await s.trading();
    await s.askAndGo("hang");
    await became(s, "restarting");
    await became(s, "running");
    // What it reports comes after its state.
    await s.until(() => s.trader.report.starts === 2);
  },
  { pace: { call: 2 } },
);

play("the engine dies while a strategy winds down", async (s) => {
  await s.trading();
  const box = s.engine.runs.box("trader")!;
  const real = box.stop.bind(box);
  box.stop = never(() => {});
  expect(await s.command("take_off")).toMatchObject(DONE);
  await became(s, "stopping");
  box.stop = real;
  await s.crash();
  await s.up();
  await became(s, "off");
});

// What the engine was in the middle of when it died.

play("a request cut off is done once after the restart", async (s) => {
  await s.trading();
  const reached = Promise.withResolvers<void>();
  s.engine.desk.act = never(reached.resolve);
  const r = s.request("set_params", "trader", { params: { size: 2 } });
  const asked = s.send(r, await s.passkey(r));
  await reached.promise;
  await s.crash();
  await s.up();
  expect(await asked).toMatchObject(DONE);
  await s.until(() => s.trader.params.size === 2);
  expect(s.front.of("answer").filter((a) => a.id === r.id)).toHaveLength(1);
});

play("a key left half checked by a restart does not stay so", async (s) => {
  await s.up();
  const reached = Promise.withResolvers<void>();
  s.engine.keys.check = never(reached.resolve);
  const adding = s.addKey("read");
  await reached.promise;
  await s.crash();
  s.shift += 300;
  await s.up();
  const [id, answer] = await adding;
  expect(answer.ok).toBe(false);
  await s.until(() => s.front.record("key", id).state === "refused");
  expect(s.front.record("key", id).reason).toContain("重新添加");
  expect((await s.addKey("read"))[1]).toMatchObject(DONE);
});

play("reports on their way when the engine died are sent again", async (s) => {
  await s.trading();
  s.front.hold(true);
  s.engine.runs.write("trader", "info", "断电前的一行");
  await s.until(() => s.front.held);
  await s.crash();
  s.front.hold(false);
  await s.up();
  await s.logged("断电前的一行");
  // Of every machine each step arrived, with none missing.
  const steps: Record<string, number[]> = {};
  for (const t of s.front.of("transition")) (steps[`${t.machine} ${t.id}`] ??= []).push(t.seq);
  for (const n of Object.values(steps)) expect(n).toEqual(n.map((_, i) => i + 1));
});

// Messages.

play("a message not handed over yet survives a restart", async (s) => {
  await s.up();
  await s.until(() => s.front.find("engine", ""));
  s.front.down = true;
  const said: Message = {
    tone: "note",
    what: "断电前说的",
    of: "",
    lines: [],
    quote: null,
    open: null,
  };
  s.engine.notices.say("alert", said, "power");
  await s.crash();
  s.front.down = false;
  await s.up();
  await s.until(() => s.front.said.length);
  expect(s.front.of("notice")).toMatchObject([{ message: said, about: "power" }]);
});

// The dead-man's switch.

play(
  "the engine says it is alive and goes on when nobody listens",
  async (s) => {
    await s.trading();
    await s.until(() => s.okx.beats === 1);
    s.okx.beats_fail = true;
    await s.engine.beat();
    expect(s.okx.beats).toBe(2);
    expect(await s.sign(await s.buy())).toMatchObject(DONE);
    await s.order("filled");
  },
  { heartbeat: true },
);

play("the engine says whose signature it takes", async (s) => {
  await s.up();
  const told = await s.until(() => s.front.find("engine", ""));
  expect(told.owner).toEqual(s.config.owner.map((k) => k.credential_id));
});
