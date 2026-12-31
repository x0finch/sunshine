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
  return (await r.json()) as BeginAnswer;
};
const call = (body: object) =>
  w.call("/engine/sync", { ...post({ after: 0, uploads: [], ...body }), as: ENGINE });
const synced = async (body: object): Promise<SyncAnswer> => {
  const r = await call(body);
  expect(r.status).toBe(200);
  return (await r.json()) as SyncAnswer;
};
const get = async <T>(path: string): Promise<T> => {
  const r = await w.call(path, { as: ENGINE });
  expect(r.status).toBe(200);
  return (await r.json()) as T;
};
const thing = (rev: number, id: string, state: string, data: unknown, gone?: boolean) => ({
  rev,
  kind: "thing",
  data: { id, state, data, ...(gone && { gone }) },
});
const stored = () =>
  w.db.prepare("SELECT machine, id, state, data, rev FROM engineThings ORDER BY machine, id").all();

it("is only the engine's", async () => {
  for (const path of ["/engine/things", "/engine/packages", "/engine/points"])
    expect((await w.call(path, { as: owner })).status).toBe(403);
  expect((await w.call("/engine/begin", { method: "POST", as: agent })).status).toBe(403);
});

it("an engine of before numbers is heard until one that has a number starts, and not after", async () => {
  expect((await call({})).status).toBe(200);
  const first = await begin();
  expect(first).toMatchObject({ generation: 1, imported: false });
  expect((await call({})).status).toBe(409);
  expect((await call({ generation: 1 })).status).toBe(200);
  // Another starts: the one before is heard no more.
  const second = await begin();
  expect(second.generation).toBe(2);
  expect((await call({ generation: 1 })).status).toBe(409);
  expect((await call({ generation: 2 })).status).toBe(200);
  expect((await call({ generation: "2" })).status).toBe(400);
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
  expect((await stored()).results).toEqual([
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
  expect((await stored()).results).toEqual([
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
    data: { big },
  });
});

it("tells a request handed to an engine before from one that was not", async () => {
  const stop = request("stop", "engine");
  expect((await ask(w, owner, stop)).status).toBe(200);
  const { generation } = await begin();
  const one = (a: SyncAnswer) =>
    a.requests.find((r) => (r.request as { id: string }).id === stop.id);
  expect(one(await synced({ generation }))?.before).toBe(false);
  // The same engine is handed it again as one that is its own.
  expect(one(await synced({ generation }))?.before).toBe(false);
  const next = await begin();
  expect(one(await synced({ generation: next.generation }))?.before).toBe(true);
  const handed = w.db.prepare("SELECT handedTo FROM requests WHERE id = ?").bind(stop.id);
  expect(await handed.first("handedTo")).toBe(next.generation);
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
  const [version] = (await synced({ generation })).packages;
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
  expect(await get(`/engine/packages?after=${version!.seq}`)).toEqual([]);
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
  const q = `strategy=s&name=funds&since=${encodeURIComponent(at(2))}&most=5`;
  // The newest first: the engine asks for the page before with `until`.
  expect(await get(`/engine/points?${q}`)).toEqual([
    [at(3), 3],
    [at(2), 2],
  ]);
  await w.db.prepare("INSERT INTO metrics VALUES ('s', 'funds', ?, 1)").bind(at(0)).run();
  await synced({
    generation,
    uploads: [{ rev: base + 9, kind: "dropPoints", data: { strategy: "s" } }],
  });
  expect(await get(`/engine/points?${q}`)).toEqual([]);
  // What the chart shows stays.
  expect(await w.db.prepare("SELECT count(*) n FROM metrics WHERE strategy = 's'").first("n")).toBe(
    1,
  );
});

it("brings over what an engine kept on its disk once, and only from the engine that may call", async () => {
  const { generation, imported } = await begin();
  expect(imported).toBe(false);
  const bring = (body: object) => w.call("/engine/bring", { ...post(body), as: ENGINE });
  const things = [{ machine: "exchangeKey", id: "k", state: "usable", data: { name: "日常" } }];
  expect((await bring({ generation: generation - 1, things })).status).toBe(409);
  expect((await bring({ generation, things })).status).toBe(200);
  const kept = w.db.prepare("SELECT data FROM engineThings WHERE machine = 'exchangeKey'");
  expect(await kept.first("data")).toBe('{"name":"日常"}');
  expect((await w.call("/engine/brought", { ...post({ generation }), as: ENGINE })).status).toBe(
    200,
  );
  expect((await bring({ generation, things })).status).toBe(409);
  expect((await begin()).imported).toBe(true);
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
  expect(first[0]).toEqual([at(0), 0]);
  const until = encodeURIComponent(first.at(-1)![0]);
  const rest = await get<[string, number][]>(
    `/engine/points?strategy=c&name=funds&since=${since}&until=${until}&most=1000`,
  );
  expect(rest.map(([, v]) => v)).toEqual([...Array.from({ length: 200 }, (_, i) => 500 + i), 99]);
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
  await (await w.mf.getWorker()).scheduled({ cron: "* * * * *", scheduledTime: three });
  const left = await w.db.prepare("SELECT at FROM points WHERE strategy = 'p' ORDER BY at").all();
  expect(left.results.map((r) => r.at)).toEqual([at(6), at(1)]);
  expect(await w.db.prepare("SELECT count(*) n FROM metrics WHERE strategy = 'p'").first("n")).toBe(
    1,
  );
  // By the time alone, through its index: what it reads does not grow with what is kept.
  const plan = await w.db
    .prepare("EXPLAIN QUERY PLAN DELETE FROM points WHERE at < ?")
    .bind(at(7))
    .all();
  expect(JSON.stringify(plan.results)).toContain("points_at");
});

it("hands an engine that starts every signature one before it was handed and did not answer", async () => {
  const order = request("signOrder", "1001", {
    hash: "f".repeat(64),
    signedAt: new Date().toISOString(),
  });
  expect((await ask(w, owner, order)).status).toBe(200);
  const { generation } = await begin();
  await synced({ generation });
  // Its deadline passes before another engine starts.
  await w.db.prepare("UPDATE requests SET state = 'expired' WHERE id = ?").bind(order.id).run();
  const next = await begin();
  expect(next.handed.map((h) => (h.request as { id: string }).id)).toContain(order.id);
  expect(next.handed.every((h) => h.sealed === null)).toBe(true);
  // One answered is not.
  await w.db.prepare("UPDATE requests SET state = 'applied' WHERE id = ?").bind(order.id).run();
  expect((await begin()).handed.map((h) => (h.request as { id: string }).id)).not.toContain(
    order.id,
  );
});

it("writes nothing an engine that was taken over from says", async () => {
  const { generation } = await begin();
  await begin();
  const base = generation * 2 ** 32 + 900;
  const r = await call({ generation, uploads: [thing(base, "order/7777", "proposed", {})] });
  expect(r.status).toBe(409);
  const kept = w.db.prepare("SELECT count(*) n FROM engineThings WHERE id = '7777'");
  expect(await kept.first("n")).toBe(0);
});

it("is never shown ENGINE_TOKEN itself, only what the engine works out of it", async () => {
  const shown = await w.call("/engine/session", { method: "POST", as: ENGINE_TOKEN });
  expect(shown.status).toBe(403);
  expect(ENGINE).not.toBe(ENGINE_TOKEN);
  expect((await w.call("/engine/session", { method: "POST", as: ENGINE })).status).toBe(200);
});
