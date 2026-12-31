// The engine's line: who may open one, and what is said over it.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { glance, LINE, show } from "@sunshine/shared/link";
import type { Board } from "@sunshine/shared/views";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { looker } from "../../../packages/strategy/test/samples.ts";
import {
  add,
  ask,
  ENGINE,
  post,
  request,
  setUp,
  start,
  sync,
  tool,
  type Session,
  type Worker,
} from "./worker.ts";

let w: Worker;
let owner: Session;
let agent: string;
beforeAll(async () => {
  w = await start();
  owner = await setUp(w);
  agent = await add(w, owner, "addAgent", "claude");
}, 60_000);
afterAll(() => w.mf.dispose());

/** A line as the engine opens it, and what came over it so far. */
async function line(as: string | Session = ENGINE) {
  const answered = await w.call(LINE.path, { as, headers: { upgrade: "websocket" } });
  const ws = (answered as unknown as { webSocket: WebSocket | null }).webSocket;
  const heard: string[] = [];
  ws?.accept();
  ws?.addEventListener("message", (m) => void heard.push(String(m.data)));
  const hears = async (word: string, times: number): Promise<void> => {
    for (let i = 0; i < 100 && heard.filter((h) => h === word).length < times; i++)
      await new Promise((done) => setTimeout(done, 20));
    expect(heard.filter((h) => h === word)).toHaveLength(times);
  };
  /** Until everything said over the line so far is heard: it comes in order, and so does the answer
   * to this. */
  let asked = 0;
  const settled = async (): Promise<void> => {
    asked += 1;
    ws!.send(LINE.ping);
    await hears(LINE.pong, asked);
  };
  return { status: answered.status, ws, heard, hears, settled };
}

it("only the engine opens a line, and only as a WebSocket", async () => {
  expect((await line(owner)).status).toBe(403);
  expect((await line(agent)).status).toBe(403);
  expect((await line("not-the-engine-credential-00000000")).status).toBe(401);
  expect((await w.call(LINE.path, { as: ENGINE })).status).toBe(426);
  const open = await line();
  expect(open.status).toBe(101);
  open.ws!.close();
});

it("a line is given by the database as it stands, never by what a browser would remember", async () => {
  // A session of its own, so that ending it ends no other test's.
  const given = await w.call("/engine/session", { method: "POST", as: ENGINE });
  const { token: session } = (await given.json()) as { token: string };
  // The engine is sent nothing to keep.
  const body = post({ uploads: [], after: 0 });
  const synced = await w.call("/engine/sync", { ...body, as: session });
  expect(synced.status).toBe(200);
  expect(synced.headers.getSetCookie()).toEqual([]);
  // Whoever held its session as a browser holds one would be given what to remember of it.
  const token = `__Secure-sunshine.session_token=${encodeURIComponent(session)}`;
  const read = await w.call("/api/me", { headers: { cookie: token } });
  const remembered = read.headers.getSetCookie().find((c) => c.includes("session_data="));
  expect(remembered).toBeDefined();
  const cookie = `${token}; ${remembered!.split(";")[0]}`;
  const open = await w.call(LINE.path, { headers: { cookie, upgrade: "websocket" } });
  expect(open.status).toBe(101);
  (open as unknown as { webSocket: WebSocket }).webSocket.accept();
  (open as unknown as { webSocket: WebSocket }).webSocket.close();
  // The session over, as when a release comes with another credential: no line, whatever is
  // remembered.
  await w.db.prepare("DELETE FROM session WHERE token = ?").bind(session.split(".")[0]).run();
  const after = await w.call(LINE.path, { headers: { cookie, upgrade: "websocket" } });
  expect(after.status).toBe(401);
});

it("the engine is told at once of what waits for it, and of nothing that does not", async () => {
  const first = await line();
  const second = await line();
  // Answered by the engine: the emergency stop, what an agent submits and what it tells a strategy.
  await ask(w, owner, request("stop", "engine"));
  await first.hears(LINE.nudge, 1);
  await second.hears(LINE.nudge, 1);
  expect(
    (await tool(w, agent, "submit_package", { files: looker(), note: "第一稿，试试看" })).error,
  ).toBe(false);
  await first.hears(LINE.nudge, 2);
  // Answered here: no engine has anything to do with it.
  await add(w, owner, "invite", "朋友");
  await w.call("/api/board", { as: owner });
  // A sign of life is answered.
  await first.settled();
  expect(first.heard.filter((h) => h === LINE.nudge)).toHaveLength(2);
  // A line that ended is told nothing more.
  second.ws!.close(1000, "done");
  await ask(w, owner, request("stop", "engine"));
  await first.hears(LINE.nudge, 3);
  expect(second.heard.filter((h) => h === LINE.nudge)).toHaveLength(2);
  first.ws!.close();
});

const OLD = "2026-01-01T00:00:00.000Z";
const link = () =>
  w.db
    .prepare(
      "SELECT state, lastSeen, (SELECT state FROM engineLine) line, (SELECT state FROM engineLine) = 'open' linked FROM engineLink",
    )
    .first<{ state: string; line: string; linked: number; lastSeen: string }>();
const shown = async () =>
  ((await (await w.call("/api/board", { as: owner })).json()) as Board).link;
const until = async (what: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 100 && !(await what()); i++)
    await new Promise((done) => setTimeout(done, 20));
  expect(await what()).toBe(true);
};

it("on its line the engine is there without calling, and after it has as long as it always had", async () => {
  await w.db.prepare("UPDATE engineLink SET state = 'offline', lastSeen = ?").bind(OLD).run();
  const open = await line();
  expect(await link()).toMatchObject({ state: "online", line: "open" });
  // However long ago it called: nothing is written down of its calls, and it is not taken for gone.
  await w.db.prepare("UPDATE engineLink SET lastSeen = ?").bind(OLD).run();
  await sync(w);
  expect((await link())!.lastSeen).toBe(OLD);
  const now = await shown();
  expect(now.state).toBe("online");
  expect(Date.now() - Date.parse(now.lastSeen)).toBeLessThan(5000);
  // The line ends: there since just now, and gone when it does not call in time.
  open.ws!.close(1000, "done");
  await until(async () => (await link())!.linked === 0);
  expect((await link())!.line).toBe("ended");
  expect(Date.now() - Date.parse((await link())!.lastSeen)).toBeLessThan(5000);
  expect((await shown()).state).toBe("online");
  await w.db.prepare("UPDATE engineLink SET lastSeen = ?").bind(OLD).run();
  expect((await shown()).state).toBe("offline");
  // A line taken anew brings it back at once.
  const again = await line();
  expect((await shown()).state).toBe("online");
  again.ws!.close();
  await until(async () => (await link())!.linked === 0);
});

it("a line that gives no sign of life is ended, and one that is not there counts for none", async () => {
  const hubs = await w.mf.getDurableObjectNamespace("HUB");
  const hub = hubs.get(hubs.idFromName("engine")) as unknown as {
    check(at: number): Promise<number>;
  };
  // The lines of before have ended.
  await until(async () => (await hub.check(Date.now())) === 0);
  const silent = await line();
  expect(await hub.check(Date.now())).toBe(1);
  // One that answers is kept, however long it has been there.
  await silent.settled();
  expect(await hub.check(Date.now() + LINE.silentMs - 5000)).toBe(1);
  expect(await hub.check(Date.now() + LINE.silentMs + 5000)).toBe(0);
  // Written down as a line although there is none: the minute's look sets that right.
  await w.db.prepare("UPDATE engineLine SET state = 'open'").run();
  await (await w.mf.getWorker()).scheduled({ cron: "* * * * *" });
  expect((await link())!.line).toBe("none");
});

it("who looks at a strategy has the engine asked how it stands, when what is stored is not of just now", async () => {
  const id = (JSON.parse(looker()["manifest.json"]!) as { id: string }).id;
  const says = (rev: number, updatedAt: string) => ({
    rev,
    kind: "strategy",
    data: { id, name: "监控", state: "running", params: {}, report: {}, updatedAt },
  });
  await sync(w, [says(900_001, OLD)]);
  const open = await line();
  const word = show(id);
  expect((await w.call(`/api/strategies/${id}`, { as: owner })).status).toBe(200);
  await open.hears(word, 1);
  // Said just now: nobody is asked again.
  await sync(w, [says(900_002, new Date().toISOString())]);
  await w.call(`/api/strategies/${id}`, { as: owner });
  await open.settled();
  expect(open.heard.filter((h) => h === word)).toHaveLength(1);
  // A list it is on: asked when the page says so, which it does once a minute, and by an agent's
  // reading, which then waits a moment for what the engine says.
  await sync(w, [says(900_010, OLD)]);
  const read = glance([id]);
  await w.call("/api/board", { as: owner });
  await open.settled();
  expect(open.heard.filter((h) => h === read)).toHaveLength(0);
  await w.call("/api/board?fresh=1", { as: owner });
  await open.hears(read, 1);
  const began = Date.now();
  expect((await tool(w, agent, "list_strategies")).error).toBe(false);
  await open.hears(read, 2);
  expect(Date.now() - began).toBeGreaterThan(1000);
  expect((await tool(w, agent, "read_strategy", { strategy: id })).error).toBe(false);
  await open.hears(read, 3);
  // Said just now: an agent's reading asks nobody and waits for nothing.
  await sync(w, [says(900_011, new Date().toISOString())]);
  const quick = Date.now();
  await tool(w, agent, "list_strategies");
  expect(Date.now() - quick).toBeLessThan(1000);
  expect(open.heard.filter((h) => h === read)).toHaveLength(3);
  // Without a line the engine says it as often as it always did, and nobody has to ask.
  open.ws!.close(1000, "done");
  await until(async () => (await link())!.linked === 0);
  await sync(w, [says(900_020, OLD)]);
  expect((await w.call(`/api/strategies/${id}`, { as: owner })).status).toBe(200);
});

it("a line taken while the look was on its way is written down as it is", async () => {
  const hubs = await w.mf.getDurableObjectNamespace("HUB");
  const hub = hubs.get(hubs.idFromName("engine")) as unknown as {
    check(at: number): Promise<number>;
    look(): Promise<void>;
  };
  await until(async () => (await hub.check(Date.now())) === 0);
  // Written down as open, with no line there: the look finds none, and before it says so one is taken.
  await w.db.prepare("UPDATE engineLine SET state = 'open'").run();
  expect(await hub.check(Date.now())).toBe(0);
  const taken = await line();
  await hub.look();
  expect(await link()).toMatchObject({ state: "online", line: "open" });
  // And should it ever stand as none and gone with a line that lives, the next look sets it right.
  await w.db.prepare("UPDATE engineLine SET state = 'none'").run();
  await w.db.prepare("UPDATE engineLink SET state = 'offline'").run();
  await hub.look();
  expect(await link()).toMatchObject({ state: "online", line: "open" });
  taken.ws!.close(1000, "done");
  await until(async () => (await link())!.linked === 0);
});

it("a Telegram that does not answer keeps no line waiting", async () => {
  let asked = 0;
  const telegram = createServer(() => void (asked += 1));
  await new Promise<void>((done) => telegram.listen(0, "127.0.0.1", done));
  const slow = await start(`http://127.0.0.1:${(telegram.address() as AddressInfo).port}`);
  try {
    // A message is due, and the engine's time to come back is over: the look settles that and has
    // the owner told, which here never ends.
    await slow.db
      .prepare(
        "INSERT INTO notices (id, topic, asks, text, state, at, due) VALUES ('due', 'alert', 0, 'due', 'pending', ?1, ?1)",
      )
      .bind(OLD)
      .run();
    await slow.db.prepare("UPDATE engineLine SET state = 'ended'").run();
    const hubs = await slow.mf.getDurableObjectNamespace("HUB");
    const hub = hubs.get(hubs.idFromName("engine")) as unknown as { look(): Promise<void> };
    const looking = hub.look();
    // Telegram is being asked and does not answer: a line asked for now is given all the same.
    await until(() => Promise.resolve(asked > 0));
    const began = Date.now();
    const given = await slow.call(LINE.path, { as: ENGINE, headers: { upgrade: "websocket" } });
    expect(given.status).toBe(101);
    expect(Date.now() - began).toBeLessThan(3000);
    await looking;
    const ws = (given as unknown as { webSocket: WebSocket }).webSocket;
    ws.accept();
    ws.close(1000, "done");
  } finally {
    await slow.mf.dispose();
    telegram.closeAllConnections();
    telegram.close();
  }
}, 60_000);
