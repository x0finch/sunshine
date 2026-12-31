// The machines the back end owns, on the real database.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LINE } from "@sunshine/shared/link";
import { MACHINES, type MachineName } from "@sunshine/shared/machine";
import type { Board, People } from "@sunshine/shared/views";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Env } from "../src/env.ts";
import { finish } from "../src/requests.ts";
import { dbOf } from "../src/db.ts";
import { move, sweep } from "../src/state.ts";
import {
  ENGINE,
  add,
  ask,
  join,
  request,
  setUp,
  start,
  sync,
  type Session,
  type Worker,
} from "./worker.ts";

let w: Worker;
let owner: Session;
beforeAll(async () => {
  w = await start();
  owner = await setUp(w);
});
afterAll(() => w.mf.dispose());
const d1 = () => w.db as unknown as D1Database;
const db = () => dbOf({ DB: d1() });
const all = async <T>(sql: string, ...values: unknown[]) =>
  (
    await d1()
      .prepare(sql)
      .bind(...values)
      .all<T>()
  ).results;

const PAST = "2026-01-01T00:00:00.000Z";
const PUT = {
  viewer: (id: string, state: string) =>
    d1()
      .prepare(
        "INSERT INTO user (id, role, name, email, state, createdAt, updatedAt) VALUES (?1, 'viewer', ?1, ?1 || '@sunshine.invalid', ?2, 0, 0)",
      )
      .bind(id, state),
  agent: (id: string, state: string) =>
    d1()
      .prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, id, state, `hash of ${id}`, PAST, PAST),
  request: (id: string, state: string) =>
    d1()
      .prepare(
        "INSERT INTO requests (id, kind, target, request, state, deadline, createdAt) VALUES (?, 'stop', 'engine', '{}', ?, ?, ?)",
      )
      .bind(id, state, PAST, PAST),
  engineLine: (id: string, state: string) =>
    d1().prepare("INSERT INTO engineLine VALUES (?, ?)").bind(id, state),
  engineLink: (id: string, state: string) =>
    d1().prepare("INSERT INTO engineLink (id, state, lastSeen) VALUES (?, ?, '')").bind(id, state),
  notice: (id: string, state: string) =>
    d1()
      .prepare(
        "INSERT INTO notices (id, topic, asks, text, state, at, due) VALUES (?1, 'alert', 0, ?1, ?2, ?3, ?3)",
      )
      .bind(id, state, PAST),
  phone: (id: string, state: string) =>
    d1()
      .prepare("INSERT INTO phones VALUES (?1, ?1, '', '', '', '', '', ?2, ?3)")
      .bind(id, state, PAST),
  push: (id: string, state: string) =>
    d1()
      .prepare("INSERT INTO pushes (id, notice, phone, state, due) VALUES (?1, '', '', ?2, ?3)")
      .bind(id, state, PAST),
};
const TABLE = {
  viewer: "user",
  agent: "agents",
  request: "requests",
  engineLink: "engineLink",
  engineLine: "engineLine",
  notice: "notices",
  phone: "phones",
  push: "pushes",
} as const;

describe("every event in every state moves as defined or leaves no trace", () => {
  for (const name of Object.keys(PUT) as (keyof typeof PUT)[])
    it(`${name}`, async () => {
      const m = MACHINES[name]!;
      for (const from of Object.keys(m.states))
        for (const event of Object.keys(m.events)) {
          const id = `${name} ${from} ${event}`;
          await PUT[name](id, from).run();
          const rule = m.transitions.find(
            (t) => t.from.includes(from) && t.on === event && t.when === undefined,
          );
          expect([id, await move(db(), name, id, event)]).toEqual([
            id,
            rule ? (rule.to ?? from) : null,
          ]);
          const [now] = await all<{ state: string }>(
            `SELECT state FROM ${TABLE[name]} WHERE id = ?`,
            id,
          );
          expect([id, now!.state]).toEqual([id, rule?.to ?? from]);
          const steps = await all<{ event: string; fromState: string; toState: string }>(
            "SELECT event, fromState, toState FROM transitions WHERE machine = ? AND id = ?",
            name,
            id,
          );
          expect([id, steps]).toEqual([
            id,
            rule ? [{ event, fromState: from, toState: rule.to ?? from }] : [],
          ]);
          await d1().prepare(`DELETE FROM ${TABLE[name]} WHERE id = ?`).bind(id).run();
          await d1().prepare("DELETE FROM transitions WHERE id = ?").bind(id).run();
        }
    });
  it("moved by two at once, it moves once", async () => {
    await PUT.request("twice", "waiting").run();
    const both = await Promise.all([
      move(db(), "request", "twice", "APPLIED"),
      move(db(), "request", "twice", "DEADLINE"),
    ]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await all("SELECT 1 FROM transitions WHERE id = 'twice'")).toHaveLength(1);
    await d1().prepare("DELETE FROM requests WHERE id = 'twice'").run();
    await d1().prepare("DELETE FROM transitions WHERE id = 'twice'").run();
  });
});

it("in use, each of them takes every turn it has", async () => {
  const late = (table: string, name: string) =>
    d1().prepare(`UPDATE ${table} SET deadline = ? WHERE name = ?`).bind(PAST, name).run();
  const people = async () => (await (await w.call("/api/people", { as: owner })).json()) as People;
  const link = async () =>
    ((await (await w.call("/api/board", { as: owner })).json()) as Board).link.state;

  // Viewers: one comes in and is removed, one is removed before that, one never comes.
  const ken = await join(w, await add(w, owner, "invite", "Ken"));
  await add(w, owner, "invite", "Mia");
  await add(w, owner, "invite", "Leo");
  await late("user", "Leo");
  const viewer = async (n: string) => (await people()).viewers.find((v) => v.name === n)!;
  expect((await viewer("Leo")).state).toBe("expired");
  for (const n of ["Ken", "Mia"]) {
    await ask(w, owner, request("removeViewer", (await viewer(n)).id));
    expect((await viewer(n)).state).toBe("removed");
  }
  expect((await w.call("/api/board", { as: ken })).status).toBe(401);

  // Agents, the same.
  const mcp = (credential: string) =>
    w.call("/mcp", { method: "POST", body: "{}", as: credential });
  const one = await add(w, owner, "addAgent", "one");
  await add(w, owner, "addAgent", "two");
  const three = await add(w, owner, "addAgent", "three");
  expect((await mcp(one)).status).not.toBe(401);
  await late("agents", "three");
  expect((await mcp(three)).status).toBe(401);
  const agent = async (n: string) => (await people()).agents.find((a) => a.name === n)!;
  expect((await agent("one")).state).toBe("active");
  expect((await agent("three")).state).toBe("expired");
  for (const n of ["one", "two"]) await ask(w, owner, request("removeAgent", (await agent(n)).id));
  expect((await mcp(one)).status).toBe(401);
  expect((await agent("two")).state).toBe("removed");

  // Requests: answered in time and too late, with a yes and with a no.
  expect(await link()).toBe("offline");
  let rev = 1;
  for (const waits of [false, true])
    for (const ok of [true, false]) {
      const r = request("rejectOrder", "1001");
      await ask(w, owner, r);
      if (waits) {
        await d1().prepare("UPDATE requests SET deadline = ? WHERE id = ?").bind(PAST, r.id).run();
        await sweep(db());
      }
      const read = async () =>
        ((await (await w.call(`/api/requests/${r.id}`, { as: owner })).json()) as { state: string })
          .state;
      expect(await read()).toBe(waits ? "expired" : "waiting");
      await sync(w, [{ rev: rev++, kind: "answer", data: { id: r.id, ok, text: "" } }]);
      expect(await read()).toBe(ok ? "applied" : "failed");
    }

  // The engine's link.
  expect(await link()).toBe("online");
  await d1().prepare("UPDATE engineLink SET lastSeen = ?").bind(PAST).run();
  expect(await link()).toBe("offline");

  // The engine's line: opened, ended and settled, opened anew before that, and found silent.
  const line = async () => (await all<{ state: string }>("SELECT state FROM engineLine"))[0]!.state;
  const becomes = async (state: string): Promise<void> => {
    for (let i = 0; i < 100 && (await line()) !== state; i++)
      await new Promise((done) => setTimeout(done, 20));
    expect(await line()).toBe(state);
  };
  const open = async (): Promise<WebSocket> => {
    const answered = await w.call(LINE.path, { as: ENGINE, headers: { upgrade: "websocket" } });
    const ws = (answered as unknown as { webSocket: WebSocket }).webSocket;
    ws.accept();
    await becomes("open");
    return ws;
  };
  const hubs = await w.mf.getDurableObjectNamespace("HUB");
  // What its alarm does, half a minute after the last line ended.
  const hub = hubs.get(hubs.idFromName("engine")) as unknown as { look(): Promise<void> };
  (await open()).close(1000, "done");
  await becomes("ended");
  await hub.look();
  await becomes("none");
  (await open()).close(1000, "done");
  await becomes("ended");
  (await open()).close(1000, "done");
  await becomes("ended");
  // Written down as open although no line is there: the frontend's own look sets that right.
  await d1().prepare("UPDATE engineLine SET state = 'open'").run();
  await (await w.mf.getWorker()).scheduled({ cron: "*/5 * * * *" });
  await becomes("none");

  const made = new Set(
    (
      await all<{ machine: string; fromState: string; event: string }>(
        "SELECT DISTINCT machine, fromState, event FROM transitions",
      )
    ).map((t) => `${t.machine} ${t.fromState} ${t.event}`),
  );
  // A message takes its turns in tell.test.ts, a phone and what is pushed to it in push.test.ts.
  const used = Object.keys(PUT).filter((name) => !["notice", "phone", "push"].includes(name));
  const defined = used.flatMap((name) =>
    MACHINES[name as MachineName].transitions.flatMap((t) =>
      t.from.map((from) => `${name} ${from} ${t.on}`),
    ),
  );
  expect(defined.filter((t) => !made.has(t))).toEqual([]);
});

it("a request is never read as refused without the reason", async () => {
  await PUT.request("half", "waiting").run();
  // Whoever reads it next does so before anything more is stored.
  let moved = false;
  const cut = new Proxy(d1(), {
    get(it, name) {
      if (moved) throw new Error("cut off");
      if (name === "batch")
        return async (all: D1PreparedStatement[]) => {
          const r = await it.batch(all);
          moved = true;
          return r;
        };
      const value = Reflect.get(it, name) as unknown;
      return typeof value === "function" ? value.bind(it) : value;
    },
  });
  await finish({ DB: cut } as Env, "half", false, "还在用它").catch(() => {});
  expect(
    await d1().prepare("SELECT state, answer FROM requests WHERE id = 'half'").first(),
  ).toEqual({ state: "failed", answer: "还在用它" });
  // One that is over keeps the answer it had.
  await finish({ DB: d1() } as Env, "half", true, "");
  expect(await d1().prepare("SELECT answer FROM requests WHERE id = 'half'").first("answer")).toBe(
    "还在用它",
  );
});

it("what was stored with underscores in its names is read under the names of now", async () => {
  const old = {
    created_at: PAST,
    shown: { expires_at: PAST, strategy: "均线_卖期权", venue: "okx" },
    kind: "set_params",
  };
  await d1()
    .prepare("INSERT INTO records VALUES ('order', 'older', 1, 's', 'waiting', ?, ?)")
    .bind(PAST, JSON.stringify(old))
    .run();
  await d1()
    .prepare(
      "INSERT INTO transitions VALUES ('exchange_key', 'older', 1, 'CONFIRMED', 'checking', 'usable', ?)",
    )
    .bind(PAST)
    .run();
  const sql = readFileSync(
    fileURLToPath(new URL("../migrations/0007_camel_case.sql", import.meta.url).href),
    "utf8",
  );
  const updates = sql.split("\n").filter((line) => line.startsWith("UPDATE"));
  for (const update of updates) await d1().prepare(update).run();
  const [record] = await all<{ data: string }>("SELECT data FROM records WHERE id = 'older'");
  expect(JSON.parse(record!.data)).toEqual({
    createdAt: PAST,
    // A word of somebody's own with an underscore in it stays as it was written.
    shown: { expiresAt: PAST, strategy: "均线_卖期权", capability: "okx" },
    kind: "setParams",
  });
  expect(await all("SELECT machine FROM transitions WHERE id = 'older'")).toEqual([
    { machine: "exchangeKey" },
  ]);
});

it("an upload the engine sends broken is left out, and holds up neither the others nor the answer", async () => {
  const log = { strategy: "s", version: "s@1", at: PAST, level: "info", text: "kept all the same" };
  const uploads = [
    { rev: 7001, kind: "metric", data: { strategy: "s", name: "funds", at: PAST } },
    { rev: 7002, kind: "answer" },
    { kind: "order", data: { id: "9" } },
    { rev: 7003, kind: "log", data: log },
  ];
  const answer = await sync(w, uploads);
  expect(Array.isArray(answer.requests)).toBe(true);
  expect(await all("SELECT text FROM logs WHERE text = 'kept all the same'")).toHaveLength(1);
});
