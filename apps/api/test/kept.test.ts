// What the engine keeps here: it is given a number when it starts, only its calls are taken from
// then on, and it reads back what it kept.
import type { BeginAnswer, StoredThing, SyncAnswer } from "@sunshine/shared/records";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { looker } from "../../../packages/strategy/test/samples.ts";
import {
  add,
  ask,
  ENGINE,
  ENGINE_TOKEN,
  post,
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

const begin = async (): Promise<BeginAnswer> => {
  const r = await w.call("/engine/begin", { method: "POST", as: ENGINE });
  expect(r.status).toBe(200);
  const begun: unknown = await r.json();
  return begun as BeginAnswer;
};
const call = (body: object) =>
  w.call("/engine/sync", { ...post({ after: 0, uploads: [], ...body }), as: ENGINE });
const synced = async (body: object): Promise<SyncAnswer> => {
  const r = await call(body);
  expect(r.status).toBe(200);
  const answered: unknown = await r.json();
  return answered as SyncAnswer;
};
const get = async <T>(path: string): Promise<T> => {
  const r = await w.call(path, { as: ENGINE });
  expect(r.status).toBe(200);
  const answered: unknown = await r.json();
  return answered as T;
};
/** What a call was answered with. */
const statusOf = async (call: Promise<Response>): Promise<number> => {
  const answered = await call;
  return answered.status;
};
/** One value of the first row a statement reads. */
const valueOf = async (sql: string, column: string, ...given: unknown[]): Promise<unknown> => {
  const statement = w.db.prepare(sql).bind(...given);
  return statement.first(column);
};
const thing = (rev: number, id: string, state: string, data: unknown, gone?: boolean) => ({
  rev,
  kind: "thing",
  data: { id, state, data, ...(gone && { gone }) },
});
/** The minute a point is kept under: one of a figure a minute. */
const minuteOf = (at: string) => `${at.slice(0, 16)}:00.000Z`;
const stored = () =>
  w.db.prepare("SELECT machine, id, state, data, rev FROM engineThings ORDER BY machine, id").all();

it("is only the engine's", async () => {
  for (const path of ["/engine/things", "/engine/packages", "/engine/points"]) {
    const read = await statusOf(w.call(path, { as: owner }));
    expect(read).toBe(403);
  }
  const begun = await statusOf(w.call("/engine/begin", { method: "POST", as: agent }));
  expect(begun).toBe(403);
});

it("an engine of before numbers is heard until one that has a number starts, and not after", async () => {
  const unnumbered = await statusOf(call({}));
  expect(unnumbered).toBe(200);
  const first = await begin();
  expect(first).toMatchObject({ generation: 1, imported: false });
  const unnumberedAfter = await statusOf(call({}));
  expect(unnumberedAfter).toBe(409);
  const firstHeard = await statusOf(call({ generation: 1 }));
  expect(firstHeard).toBe(200);
  // Another starts: the one before is heard no more.
  const second = await begin();
  expect(second.generation).toBe(2);
  const firstAfter = await statusOf(call({ generation: 1 }));
  expect(firstAfter).toBe(409);
  const secondHeard = await statusOf(call({ generation: 2 }));
  expect(secondHeard).toBe(200);
  const notANumber = await statusOf(call({ generation: "2" }));
  expect(notANumber).toBe(400);
});

it("keeps the latest of each thing, writes nothing that is as it was, and forgets what is gone", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32;
  await synced({
    generation,
    uploads: [
      thing(base + 1, "order/1001", "proposed", { a: 1 }),
      thing(base + 2, "order/1001", "signed", { a: 2 }),
      thing(base + 3, "strategyRun/s", "running", { memory: { n: 1 } }),
      thing(base + 4, "packageVersion/x@1", "submitted", {}),
    ],
  });
  const kept = await stored();
  expect(kept.results).toEqual([
    { machine: "order", id: "1001", state: "signed", data: '{"a":2}', rev: base + 2 },
    { machine: "packageVersion", id: "x@1", state: "submitted", data: "{}", rev: base + 4 },
    {
      machine: "strategyRun",
      id: "s",
      state: "running",
      data: '{"memory":{"n":1}}',
      rev: base + 3,
    },
  ]);
  // The same again is not written: its rev stays.
  await synced({ generation, uploads: [thing(base + 5, "order/1001", "signed", { a: 2 })] });
  // An older one gives way to what is stored.
  await synced({ generation, uploads: [thing(base, "strategyRun/s", "running", { memory: {} })] });
  await synced({ generation, uploads: [thing(base + 6, "packageVersion/x@1", "", null, true)] });
  const left = await stored();
  expect(left.results).toEqual([
    { machine: "order", id: "1001", state: "signed", data: '{"a":2}', rev: base + 2 },
    {
      machine: "strategyRun",
      id: "s",
      state: "running",
      data: '{"memory":{"n":1}}',
      rev: base + 3,
    },
  ]);
});

it("reads back what was kept a page at a time, unread", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32;
  const big = "x".repeat(200_000);
  await synced({
    generation,
    uploads: [1, 2, 3, 4].map((n) => thing(base + n, `keyUse/k${n}`, "fresh", { big })),
  });
  const seen: StoredThing[] = [];
  let after = "";
  let pages = 0;
  do {
    const page = await get<{ things: StoredThing[]; next: string }>(
      `/engine/things?after=${encodeURIComponent(after)}`,
    );
    seen.push(...page.things);
    after = page.next;
    pages += 1;
  } while (after);
  expect(pages).toBeGreaterThan(1);
  expect(seen.filter((t) => t.machine === "keyUse").map((t) => t.id)).toEqual([
    "k1",
    "k2",
    "k3",
    "k4",
  ]);
  expect(seen.find((t) => t.id === "k2")).toEqual({
    machine: "keyUse",
    id: "k2",
    state: "fresh",
    steps: 0,
    data: { big },
  });
});

it("tells a request handed to an engine before from one that was not", async () => {
  const stop = request("stop", "engine");
  const asked = await statusOf(ask(w, owner, stop));
  expect(asked).toBe(200);
  const { generation } = await begin();
  const one = (a: SyncAnswer) =>
    a.requests.find((r) => (r.request as { id: string }).id === stop.id);
  const handed = await synced({ generation });
  expect(one(handed)?.before).toBe(false);
  // The same engine is handed it again as one that is its own.
  const again = await synced({ generation });
  expect(one(again)?.before).toBe(false);
  const next = await begin();
  const toNext = await synced({ generation: next.generation });
  expect(one(toNext)?.before).toBe(true);
  const handedTo = await valueOf("SELECT handedTo FROM requests WHERE id = ?", "handedTo", stop.id);
  expect(handedTo).toBe(next.generation);
});

it("counts on from what was given out, and hands back the versions it took in", async () => {
  const submitted = await tool(w, agent, "submit_package", {
    files: looker(),
    note: "第一稿，试试看",
  });
  expect(submitted.error).toBe(false);
  const { generation, counters } = await begin();
  expect(counters).toEqual({ order: 1001, notice: 0, package: 0 });
  const base = generation * 2 ** 32 + 100;
  const given = await synced({ generation });
  const [version] = given.packages;
  await synced({
    generation,
    uploads: [
      thing(base, `packageVersion/${version!.id}`, "submitted", {}),
      thing(base + 1, "order/1002", "proposed", {}),
      {
        rev: base + 2,
        kind: "notice",
        data: {
          id: "n1005",
          topic: "alert",
          asks: false,
          message: {},
          at: new Date().toISOString(),
        },
      },
    ],
  });
  const again = await begin();
  expect(again.counters).toEqual({ order: 1002, notice: 1005, package: version!.seq });
  const packages = await get<{ id: string; files: object }[]>("/engine/packages?after=0");
  expect(packages.map((p) => p.id)).toEqual([version!.id]);
  expect(packages[0]!.files).toEqual(version!.files);
  const after = await get(`/engine/packages?after=${version!.seq}`);
  expect(after).toEqual([]);
});

it("keeps every point of a figure, gives the latest of them, and forgets them apart from the chart", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32 + 200;
  const start = Date.now() - 3600_000;
  const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
  await synced({
    generation,
    uploads: [1, 2, 3].map((m) => ({
      rev: base + m,
      kind: "point",
      data: { strategy: "s", name: "funds", at: at(m), value: m },
    })),
  });
  const q = `strategy=s&name=funds&since=${encodeURIComponent(minuteOf(at(2)))}&most=5`;
  // The newest first: the engine asks for the page before with `until`.
  const latest = await get(`/engine/points?${q}`);
  expect(latest).toEqual([
    [minuteOf(at(3)), 3],
    [minuteOf(at(2)), 2],
  ]);
  await w.db.prepare("INSERT INTO metrics VALUES ('s', 'funds', ?, 1)").bind(at(0)).run();
  await synced({
    generation,
    uploads: [{ rev: base + 9, kind: "dropPoints", data: { strategy: "s" } }],
  });
  const dropped = await get(`/engine/points?${q}`);
  expect(dropped).toEqual([]);
  // What the chart shows stays.
  const chart = await valueOf("SELECT count(*) n FROM metrics WHERE strategy = 's'", "n");
  expect(chart).toBe(1);
});

it("brings over what an engine kept on its disk once, and only from the engine that may call", async () => {
  const { generation, imported } = await begin();
  expect(imported).toBe(false);
  const bring = (body: object) => w.call("/engine/bring", { ...post(body), as: ENGINE });
  const things = [{ machine: "exchangeKey", id: "k", state: "usable", data: { name: "日常" } }];
  const fromAnother = await statusOf(bring({ generation: generation - 1, things }));
  expect(fromAnother).toBe(409);
  // Every point of the old disk, kept as the engine's are: one a minute, its last.
  const minute = new Date(Date.now() - 3600_000).toISOString().slice(0, 16);
  const points = [10, 40].map((second, i) => ({
    strategy: "b",
    name: "funds",
    at: `${minute}:${second}.000Z`,
    value: i + 1,
  }));
  const brought = await statusOf(bring({ generation, things, points }));
  expect(brought).toBe(200);
  const broughtPoints = await w.db
    .prepare("SELECT at, value FROM points WHERE strategy = 'b'")
    .all();
  expect(broughtPoints.results).toEqual([{ at: `${minute}:00.000Z`, value: 2 }]);
  const kept = w.db.prepare("SELECT data FROM engineThings WHERE machine = 'exchangeKey'");
  const data = await kept.first("data");
  expect(data).toBe('{"name":"日常"}');
  const done = await statusOf(w.call("/engine/brought", { ...post({ generation }), as: ENGINE }));
  expect(done).toBe(200);
  const twice = await statusOf(bring({ generation, things }));
  expect(twice).toBe(409);
  const later = await begin();
  expect(later.imported).toBe(true);
});

it("keeps every point of a week apart from the chart, and gives a figure's course a page at a time", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32 + 300;
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  // Every point of the last hours, and of what is older one an hour in what the chart reads.
  await synced({
    generation,
    uploads: Array.from({ length: 700 }, (_, i) => ({
      rev: base + i,
      kind: "point",
      data: { strategy: "c", name: "funds", at: at(i), value: i },
    })),
  });
  const old = new Date(now - 10 * 86_400_000).toISOString().replace(/:.*/, ":00:00.000Z");
  await w.db.prepare("INSERT INTO metrics VALUES ('c', 'funds', ?, 99)").bind(old).run();
  // The chart is as it was: no point of them is in it.
  const chart = await w.db
    .prepare("SELECT count(*) n FROM metrics WHERE strategy = 'c'")
    .first("n");
  expect(chart).toBe(1);
  const since = encodeURIComponent(new Date(now - 30 * 86_400_000).toISOString());
  const first = await get<[string, number][]>(
    `/engine/points?strategy=c&name=funds&since=${since}&most=1000`,
  );
  expect(first).toHaveLength(500);
  expect(first[0]).toEqual([minuteOf(at(0)), 0]);
  const until = encodeURIComponent(first.at(-1)![0]);
  const rest = await get<[string, number][]>(
    `/engine/points?strategy=c&name=funds&since=${since}&until=${until}&most=1000`,
  );
  expect(rest.map(([, v]) => v)).toEqual([...Array.from({ length: 200 }, (_, i) => 500 + i), 99]);
});

it("keeps a figure once a minute, at most: the last value said in it", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32 + 400;
  const minute = new Date(Date.now() - 3600_000).toISOString().slice(0, 16);
  const said = [
    [`${minute}:10.000Z`, 1],
    [`${minute}:20.000Z`, 2],
    [`${minute}:50.000Z`, 3],
  ] as const;
  // Said in one call, and again in another: a minute is one point either way.
  await synced({
    generation,
    uploads: said.slice(0, 2).map(([at, value], i) => ({
      rev: base + i,
      kind: "point",
      data: { strategy: "m", name: "funds", at, value },
    })),
  });
  await synced({
    generation,
    uploads: [
      {
        rev: base + 5,
        kind: "point",
        data: { strategy: "m", name: "funds", at: said[2][0], value: 3 },
      },
    ],
  });
  const kept = await w.db
    .prepare("SELECT at, value FROM points WHERE strategy = 'm' ORDER BY at")
    .all();
  expect(kept.results).toEqual([{ at: `${minute}:00.000Z`, value: 3 }]);
});

it("forgets every point older than a week, however many there are", async () => {
  const now = Date.now();
  const old = new Date(now - 9 * 86_400_000).getTime();
  // A figure kept every few seconds for a day, more than ten thousand points.
  await w.db
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 12499)
       INSERT INTO points SELECT 'many', 'funds',
         strftime('%Y-%m-%dT%H:%M:%fZ', (? + i * 7000) / 1000.0, 'unixepoch'), i FROM n`,
    )
    .bind(old)
    .run();
  const three = new Date(now);
  three.setUTCHours(3, 1, 0, 0);
  const worker = await w.mf.getWorker();
  await worker.scheduled({ cron: "* * * * *", scheduledTime: three });
  const left = await valueOf("SELECT count(*) n FROM points WHERE strategy = 'many'", "n");
  expect(left).toBe(0);
});

it("forgets points older than a week by their time, and only those", async () => {
  const now = Date.now();
  const at = (days: number) => new Date(now - days * 86_400_000).toISOString();
  for (const days of [8, 7.5, 6, 1])
    await w.db.prepare("INSERT INTO points VALUES ('p', 'funds', ?, 1)").bind(at(days)).run();
  const hour = at(8).replace(/:.*/, ":00:00.000Z");
  await w.db.prepare("INSERT INTO metrics VALUES ('p', 'funds', ?, 1)").bind(hour).run();
  const three = new Date(now);
  three.setUTCHours(3, 1, 0, 0);
  const worker = await w.mf.getWorker();
  await worker.scheduled({ cron: "* * * * *", scheduledTime: three });
  const left = await w.db.prepare("SELECT at FROM points WHERE strategy = 'p' ORDER BY at").all();
  expect(left.results.map((r) => r.at)).toEqual([at(6), at(1)]);
  const chart = await valueOf("SELECT count(*) n FROM metrics WHERE strategy = 'p'", "n");
  expect(chart).toBe(1);
  // By the time alone, through its index: what it reads does not grow with what is kept.
  const plan = await w.db
    .prepare(
      "EXPLAIN QUERY PLAN DELETE FROM points WHERE (strategy, name, at) IN (SELECT strategy, name, at FROM points WHERE at < ? ORDER BY at LIMIT 1000)",
    )
    .bind(at(7))
    .all();
  expect(JSON.stringify(plan.results)).toContain("points_at");
});

it("hands an engine that starts every signature one before it was handed and did not answer", async () => {
  const order = request("signOrder", "1001", {
    hash: "f".repeat(64),
    signedAt: new Date().toISOString(),
  });
  const asked = await statusOf(ask(w, owner, order));
  expect(asked).toBe(200);
  const { generation } = await begin();
  await synced({ generation });
  // Its deadline passes before another engine starts.
  await w.db.prepare("UPDATE requests SET state = 'expired' WHERE id = ?").bind(order.id).run();
  const next = await begin();
  expect(next.handed.map((h) => (h.request as { id: string }).id)).toContain(order.id);
  expect(next.handed.every((h) => h.sealed === null)).toBe(true);
  // One answered is not.
  await w.db.prepare("UPDATE requests SET state = 'applied' WHERE id = ?").bind(order.id).run();
  const afterAnswer = await begin();
  const stillHanded = afterAnswer.handed.map((h) => (h.request as { id: string }).id);
  expect(stillHanded).not.toContain(order.id);
});

it("writes nothing an engine that was taken over from says", async () => {
  const { generation } = await begin();
  await begin();
  const base = generation * 2 ** 32 + 900;
  const r = await call({ generation, uploads: [thing(base, "order/7777", "proposed", {})] });
  expect(r.status).toBe(409);
  const kept = w.db.prepare("SELECT count(*) n FROM engineThings WHERE id = '7777'");
  const written = await kept.first("n");
  expect(written).toBe(0);
});

it("is never shown ENGINE_TOKEN itself, only what the engine works out of it", async () => {
  const shown = await w.call("/engine/session", { method: "POST", as: ENGINE_TOKEN });
  expect(shown.status).toBe(403);
  expect(ENGINE).not.toBe(ENGINE_TOKEN);
  const given = await statusOf(w.call("/engine/session", { method: "POST", as: ENGINE }));
  expect(given).toBe(200);
});

it("keeps with each thing how many lines of its history there are, and reads them back with it", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32 + 1000;
  const counted = { ...thing(base, "order/8888", "sent", { a: 1 }), data: {} };
  counted.data = { id: "order/8888", state: "sent", steps: 3, data: { a: 1 } };
  await synced({ generation, uploads: [counted] });
  const page = await get<{ things: StoredThing[] }>("/engine/things?after=order%2F8887");
  expect(page.things[0]).toEqual({
    machine: "order",
    id: "8888",
    state: "sent",
    steps: 3,
    data: { a: 1 },
  });
  // Another line, and nothing else: written all the same.
  const more = { ...counted, rev: base + 1, data: { ...counted.data, steps: 4 } };
  await synced({ generation, uploads: [more] });
  const steps = await valueOf("SELECT steps FROM engineThings WHERE id = '8888'", "steps");
  expect(steps).toBe(4);
});

it("writes nothing of what is brought over a second time as it was", async () => {
  await w.db.prepare("UPDATE engineGeneration SET importedAt = NULL").run();
  const { generation } = await begin();
  const things = [{ machine: "order", id: "9999", state: "filled", steps: 2, data: { b: 1 } }];
  const bring = () => w.call("/engine/bring", { ...post({ generation, things }), as: ENGINE });
  await bring();
  const first = await valueOf("SELECT rev FROM engineThings WHERE id = '9999'", "rev");
  expect(first).toBe(0);
  // Written again only if it is another: an update that changes nothing is no write for D1.
  await w.db.prepare("UPDATE engineThings SET rev = -1 WHERE id = '9999'").run();
  await bring();
  const second = await valueOf("SELECT rev FROM engineThings WHERE id = '9999'", "rev");
  expect(second).toBe(-1);
});
