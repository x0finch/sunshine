// The turns a state seldom takes: each is played as it would come about, and what the owner, the
// strategy and the exchange see of it is what counts.
import type { Message } from "@sunshine/shared/records";
import { expect } from "bun:test";
import { play, trader, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };
const never = (reached: () => void) => (): Promise<never> => {
  reached();
  return new Promise(() => {});
};
/** How far each scene has read what its strategy went through. */
const read = new WeakMap<Stage, number>();
/** The strategy came to that state after the last one waited for. Read from the steps the engine
 * reports and not from where it stands now: a state it only passes through, as "starting" is for a
 * process that exits at once, may be over before anyone looks. */
const became = (s: Stage, state: string): Promise<unknown> =>
  s.until(() => {
    const steps = s.front
      .of("transition")
      .filter(
        (t) => t.machine === "strategyRun" && t.id === "trader" && t.seq > (read.get(s) ?? 0),
      );
    const step = steps.find((t) => t.to === state);
    if (step) read.set(s, step.seq);
    else if (s.trader.state === state) read.set(s, steps.at(-1)?.seq ?? read.get(s) ?? 0);
    else return false;
    return true;
  }, 40);

/** An order whose first request never arrived, once the engine is sure of it. */
async function toResign(s: Stage): Promise<Json> {
  s.okx.mode = "lostAbsent";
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
    expect(await s.ask("rejectOrder", o.id)).toMatchObject(DONE);
    await s.order("rejected");
  },
  async expire(s) {
    s.shift += 600;
    await s.order("void");
  },
  async withdraw(s) {
    expect(await s.command("pauseOpen")).toMatchObject(DONE);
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
  s.okx.mode = "lostUnfilled";
  s.okx.lookupsFail = true;
  await s.sign(await s.buy());
  await s.order("checking");
  // A failed look is not an answer: it goes on looking.
  const seen = s.okx.looked;
  await s.until(() => s.okx.looked >= seen + 3);
  await s.order("checking");
  s.okx.lookupsFail = false;
  await s.order("unfilled");
  expect(s.okx.sent).toHaveLength(1);
  await s.told("没有成交");
});

play("the emergency stop during sending looks up what may have arrived", async (s) => {
  const [reached, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  s.onOrder(async (send) => {
    reached.resolve();
    await go.promise;
    return send();
  });
  await s.trading();
  const o = await s.buy();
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
  s.okx.lookupsFail = true;
  await s.sign(await s.buy());
  await s.order("sent");
  await s.crash();
  s.okx.lookupsFail = false;
  await s.up();
  await s.order("filled");
  expect(s.okx.sent).toHaveLength(1);
});

play("opening goes on after a pause", async (s) => {
  await s.trading();
  const o = await s.buy();
  expect(await s.command("pauseOpen")).toMatchObject(DONE);
  await s.order("void");
  expect((await s.command("pauseOpen")).text).toContain("已经");
  expect(await s.command("resumeOpen")).toMatchObject(DONE);
  await s.until(() => s.trader.opens === "open");
  expect((await s.buy()).id).not.toBe(o.id);
});

// Versions.

play("a version rejected never runs", async (s) => {
  await s.trading();
  const id = await s.submit(trader({ code: "\n// 2\n" }));
  await s.until(() => s.front.find("version", id)?.state === "submitted");
  expect(await s.ask("rejectVersion", id)).toMatchObject(DONE);
  await s.until(() => s.front.record("version", id).state === "rejected");
  expect((await s.approve(id)).text).toContain("已拒绝");
  expect((await s.ask("rejectVersion", id)).text).toContain("已拒绝");
  expect(s.trader.version).toBe("trader@1");
});

// A strategy's process.

/** Does this when it starts, once so many seconds went by: approving it tries it out before. */
const starting = (work: string, seconds = 5): Json => ({
  code: `\nif (Date.now() > ${Date.now() + seconds * 1000}) { ${work} }\n`,
});
const SLOW = "await new Promise((done) => setTimeout(done, 20_000));";
/** The trader on such a version, about to start again. */
async function startsWith(s: Stage, work: string): Promise<void> {
  await s.trading();
  await s.put(trader(starting(work)));
  await Bun.sleep(5000);
  await s.askAndGo("exit");
}

const meanwhile: Record<string, (s: Stage, when: string) => Promise<unknown>> = {
  async "a new version"(s) {
    await s.done(s.approve(await s.submit(trader({ code: "\n// good\n" }))));
    await became(s, "running");
  },
  async "taken off"(s) {
    expect(await s.command("takeOff")).toMatchObject(DONE);
    await became(s, "off");
    await Bun.sleep(3000);
    expect(s.trader.state).toBe("off");
  },
  async "the engine dies"(s, when) {
    await s.crash();
    await s.up();
    // It never comes up by itself; the way back to the version before does.
    if (when === "starting") await s.done(s.approve("trader@1", "rollBack"));
    await became(s, "running");
  },
};
for (const when of ["starting", "restarting"])
  for (const [what, happens] of Object.entries(meanwhile))
    play(`while a strategy is ${when}: ${what}`, async (s) => {
      if (when === "starting") {
        await startsWith(s, SLOW);
        await became(s, "restarting");
      } else {
        await s.trading();
        await s.askAndGo("exit");
      }
      await became(s, when);
      await happens(s, when);
    });

for (const fault of ["process.exit(3)", "for (;;);", "await new Promise(() => {})"])
  play(
    `a strategy that cannot start is said once and tried again: ${fault}`,
    async (s) => {
      await startsWith(s, fault);
      await s.told("挂了");
      // Up to fall again: it is tried more than once.
      const falls = (): number =>
        s.front.of("transition").filter((t) => t.id === "trader" && t.to === "restarting").length;
      await s.until(() => falls() >= 3, 40);
      // Not at every fall.
      expect(s.front.said.filter((t) => t.includes("挂了"))).toHaveLength(1);
      // The way back is open all the same.
      await s.done(s.approve("trader@1", "rollBack"));
      await became(s, "running");
    },
    { pace: { call: 2, load: 2 } },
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

for (const when of ["starting", "restarting"])
  for (const [fault, work] of Object.entries({ exits: "process.exit(3)", hangs: SLOW }))
    play(
      `taken off while ${when} with an order at OKX, and ${fault} for good`,
      async (s) => {
        await s.trading();
        await s.put(trader(starting(work, 12)));
        const begun = performance.now();
        s.okx.lookupsFail = true;
        await s.sign(await s.buy());
        await s.order("sent");
        await Bun.sleep(12_000 - (performance.now() - begun));
        await s.askAndGo("exit");
        await became(s, "restarting");
        if (when === "starting") await became(s, "starting");
        expect(await s.command("takeOff")).toMatchObject(DONE);
        await became(s, "finishing");
        // It is tried again for as long as the order has no end, and no longer.
        const falls = (): number =>
          s.front.log.filter((l) => /process ended|in time/.test(l)).length;
        const before = falls();
        await s.until(() => falls() > before, 30);
        s.okx.lookupsFail = false;
        await s.order("filled");
        await s.until(() => s.trader.state === "off", 40);
      },
      { pace: { call: 2, load: 2 } },
    );

play("a new version takes over from one that is taken off, its order too", async (s) => {
  await s.trading();
  s.okx.lookupsFail = true;
  const o = await s.buy();
  await s.sign(o);
  await s.order("sent");
  expect(await s.command("takeOff")).toMatchObject(DONE);
  await became(s, "finishing");
  await s.put(trader({ code: "\n// good\n" }));
  await became(s, "running");
  s.okx.lookupsFail = false;
  await s.order("filled");
  await s.until(() => s.trader.report.ended.length);
  expect(s.trader.report.ended).toEqual([[o.id, "filled"]]);
  expect(s.trader.state).toBe("running");
});

play("the engine dies while a strategy winds down", async (s) => {
  await s.trading();
  const box = s.engine.runs.box("trader")!;
  const real = box.stop.bind(box);
  box.stop = never(() => {});
  expect(await s.command("takeOff")).toMatchObject(DONE);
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
  const r = s.request("setParams", "trader", { params: { size: 2 } });
  const asked = s.send(r, await s.passkey(r));
  await reached.promise;
  await s.crash();
  await s.up();
  expect(await asked).toMatchObject(DONE);
  await s.until(() => s.trader.params.size === 2);
  expect(s.front.of("answer").filter((a) => a.id === r.id)).toHaveLength(1);
});

play(
  "an emergency stop that waited for the engine holds before what waits beside it",
  async (s) => {
    await s.trading();
    const o = await s.buy();
    await s.crash();
    // Pressed while the engine was away, where it waits a day; the order was signed after it.
    const stop = s.request("stop", "engine", { expiresAt: s.later(86_400) });
    s.front.requests.push({ request: stop, assertion: null, sealed: null });
    s.shift += 200;
    const [request, assertion, sealed] = await s.signature(o);
    s.front.requests.push({ request, assertion, sealed });
    await s.up();
    expect(await s.answer(stop.id)).toMatchObject(DONE);
    expect((await s.answer(request.id)).text).toContain("紧急停止");
    await s.until(() => s.front.record("engine", "").stop === "stopped");
    await s.told("引擎已紧急停止");
    expect(s.okx.sent).toEqual([]);
  },
);

play("a key left half checked by a restart does not stay so", async (s) => {
  await s.up();
  const reached = Promise.withResolvers<void>();
  s.engine.keys.check = never(reached.resolve);
  const adding = s.addKey("read");
  await reached.promise;
  // Kept as half checked, as it would be had the frontend been told before the power cut.
  const [half] = s.engine.store.all("exchangeKey", "checking");
  s.front.kept.set(`exchangeKey/${half!.id}`, { thing: half!, rev: 0 });
  await s.crash();
  s.shift += 300;
  await s.up();
  const [id, answer] = await adding;
  expect(answer.ok).toBe(false);
  await s.until(() => s.front.record("key", id).state === "refused");
  expect(s.front.record("key", id).reason).toContain("重新添加");
  expect((await s.addKey("read"))[1]).toMatchObject(DONE);
});

play("a key whose check a power cut ended before anything was kept is checked anew", async (s) => {
  await s.up();
  const reached = Promise.withResolvers<void>();
  s.engine.keys.check = never(reached.resolve);
  const adding = s.addKey("read");
  await reached.promise;
  await s.crash();
  await s.up();
  const [id, answer] = await adding;
  expect(answer).toMatchObject(DONE);
  await s.until(() => s.front.find("key", id)?.state === "usable");
});

// Without a disk of its own, what the engine had not handed over yet is gone with a power cut: it goes
// on from what the frontend kept. The owner's choice.
play(
  "what was stored before the engine died is all there, with no line of history missing",
  async (s) => {
    await s.trading();
    s.engine.runs.write("trader", "info", "存下的一行");
    await s.logged("存下的一行");
    s.front.hold(true);
    s.engine.runs.write("trader", "info", "断电前的一行");
    await s.until(() => s.front.held);
    await s.crash();
    s.front.hold(false);
    await s.up();
    await s.until(() => s.trader.state === "running");
    await s.until(() => s.front.calls > 1);
    expect(s.front.log).toContain("存下的一行");
    expect(s.front.log).not.toContain("断电前的一行");
    // Of every machine each step arrived, with none missing.
    const steps: Record<string, number[]> = {};
    for (const t of s.front.of("transition")) (steps[`${t.machine} ${t.id}`] ??= []).push(t.seq);
    for (const n of Object.values(steps)) expect(n).toEqual(n.map((_, i) => i + 1));
  },
);

// Messages.

play("a message handed over outlives a power cut, and one that was not does not", async (s) => {
  await s.up();
  await s.until(() => s.front.find("engine", ""));
  const message = (what: string): Message => ({
    ...{ tone: "note", what, of: "", lines: [], quote: null, open: null },
  });
  s.engine.notices.say("alert", message("交出去的"), "power");
  await s.until(() => s.front.said.length);
  s.front.down = true;
  s.engine.notices.say("alert", message("断电前说的"), "power");
  await s.crash();
  s.front.down = false;
  await s.up();
  await s.until(() => s.front.calls > 2);
  expect(s.front.of("notice")).toMatchObject([{ message: message("交出去的"), about: "power" }]);
  // What comes next is numbered on from what the frontend has.
  s.engine.notices.say("alert", message("重启后说的"), "power");
  await s.until(() => s.front.said.length > 1);
  const ids = s.front.of("notice").map((n) => n.id);
  expect(new Set(ids).size).toBe(2);
});

// The dead-man's switch.

play(
  "the engine says it is alive and goes on when nobody listens",
  async (s) => {
    await s.trading();
    await s.until(() => s.okx.beats === 1);
    s.okx.beatsFail = true;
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
  expect(told.owner).toEqual(s.config.owner.map((k) => k.credentialId));
});
