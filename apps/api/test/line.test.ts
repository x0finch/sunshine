// The engine's line: who may open one, and what is said over it.
import { LINE } from "@sunshine/shared/link";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { looker } from "../../../packages/strategy/test/samples.ts";
import {
  add,
  ask,
  ENGINE,
  request,
  setUp,
  start,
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
  return { status: answered.status, ws, heard, hears };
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
  await new Promise((done) => setTimeout(done, 200));
  expect(first.heard.filter((h) => h === LINE.nudge)).toHaveLength(2);
  // A sign of life is answered, and a line that ended is told nothing more.
  first.ws!.send(LINE.ping);
  await first.hears(LINE.pong, 1);
  second.ws!.close(1000, "done");
  await ask(w, owner, request("stop", "engine"));
  await first.hears(LINE.nudge, 3);
  expect(second.heard.filter((h) => h === LINE.nudge)).toHaveLength(2);
  first.ws!.close();
});
