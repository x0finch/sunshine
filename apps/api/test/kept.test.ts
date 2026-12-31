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
/** A figure's points of a minute, as the engine sends them once the minute is over. */
const minuteOf = (rev: number, strategy: string, name: string, points: [string, number][]) => ({
  rev,
  kind: "points",
  data: { strategy, name, minute: points[0]![0].slice(0, 16), points },
});
/** A page of a figure's course, the newest first, and where the next is to start. */
interface Page {
  points: [string, unknown][];
  next: string | null;
}
/** Every page of a figure's course from `query`, as the engine reads it. */
const courseOf = async (query: string, most = 500): Promise<Page[]> => {
  const pages: Page[] = [];
  let before = "";
  for (let n = 0; n < 1000; n++) {
    const q = `${query}&most=${most}&before=${encodeURIComponent(before)}`;
    const page = await get<Page>(`/engine/points?${q}`);
    pages.push(page);
    if (page.next === null) break;
    before = page.next;
  }
  return pages;
};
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
    uploads: [1, 2, 3].map((m) => minuteOf(base + m, "s", "funds", [[at(m), m]])),
  });
  const q = `strategy=s&name=funds&since=${encodeURIComponent(at(2))}&most=5`;
  // The newest first, and nothing before it.
  const latest = await get<Page>(`/engine/points?${q}`);
  expect(latest).toEqual({
    points: [
      [at(3), 3],
      [at(2), 2],
    ],
    next: null,
  });
  await w.db.prepare("INSERT INTO metrics VALUES ('s', 'funds', ?, 1)").bind(at(0)).run();
  await synced({
    generation,
    uploads: [{ rev: base + 9, kind: "dropPoints", data: { strategy: "s" } }],
  });
  const dropped = await get<Page>(`/engine/points?${q}`);
  expect(dropped.points).toEqual([]);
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
  // The old disk's points, a minute to a row, every one of them.
  const minute = new Date(Date.now() - 3600_000).toISOString().slice(0, 16);
  const said: [string, number][] = [
    [`${minute}:10.000Z`, 1],
    [`${minute}:40.000Z`, 2],
  ];
  const minutes = [{ strategy: "b", name: "funds", minute, points: said }];
  const brought = await statusOf(bring({ generation, things, minutes }));
  expect(brought).toBe(200);
  const broughtPoints = await valueOf(
    "SELECT points FROM pointMinutes WHERE strategy = 'b' AND minute = ?",
    "points",
    minute,
  );
  expect(JSON.parse(String(broughtPoints))).toEqual(said);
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
    uploads: Array.from({ length: 700 }, (_, i) => minuteOf(base + i, "c", "funds", [[at(i), i]])),
  });
  const old = new Date(now - 10 * 86_400_000).toISOString().replace(/:.*/, ":00:00.000Z");
  await w.db.prepare("INSERT INTO metrics VALUES ('c', 'funds', ?, 99)").bind(old).run();
  // The chart is as it was: no point of them is in it.
  const chart = await w.db
    .prepare("SELECT count(*) n FROM metrics WHERE strategy = 'c'")
    .first("n");
  expect(chart).toBe(1);
  const since = encodeURIComponent(new Date(now - 30 * 86_400_000).toISOString());
  const pages = await courseOf(`strategy=c&name=funds&since=${since}`);
  expect(pages[0]!.points).toHaveLength(500);
  expect(pages[0]!.points[0]).toEqual([at(0), 0]);
  // Every minute of the week, then one an hour before it, with no gap between.
  const values = pages.flatMap((p) => p.points.map(([, v]) => v));
  expect(values).toEqual([...Array.from({ length: 700 }, (_, i) => i), 99]);
});

it("keeps a figure's points a minute to a row, every one of them as it was said", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32 + 400;
  const minute = new Date(Date.now() - 3600_000).toISOString().slice(0, 16);
  const next = new Date(Date.parse(`${minute}:00.000Z`) + 60_000).toISOString().slice(0, 16);
  const said: [string, number][] = [
    [`${minute}:10.000Z`, 1],
    [`${minute}:20.000Z`, 2],
    [`${minute}:50.000Z`, 3],
  ];
  await synced({ generation, uploads: [minuteOf(base, "m", "funds", said.slice(0, 2))] });
  // Sent again, and with what came after in the same minute: it is one row, with every point.
  await synced({
    generation,
    uploads: [
      minuteOf(base + 1, "m", "funds", said),
      minuteOf(base + 2, "m", "funds", [[`${next}:05.000Z`, 4]]),
    ],
  });
  const rows = await valueOf("SELECT count(*) n FROM pointMinutes WHERE strategy = 'm'", "n");
  expect(rows).toBe(2);
  // From the middle of a minute: what was said in it from then on is there.
  const since = encodeURIComponent(`${minute}:15.000Z`);
  const course = await get<Page>(`/engine/points?strategy=m&name=funds&since=${since}&most=10`);
  expect(course.points).toEqual([
    [`${next}:05.000Z`, 4],
    [`${minute}:50.000Z`, 3],
    [`${minute}:20.000Z`, 2],
  ]);
});

it("gives a course of full minutes page after page, every point once, however many a minute holds", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32 + 600;
  const start = Date.now() - 2 * 3600_000;
  const minuteAt = (m: number) => new Date(start + m * 60_000).toISOString().slice(0, 16);
  const said = (m: number, s: number) => `${minuteAt(m)}:${String(s).padStart(2, "0")}.000Z`;
  // Forty minutes of sixty points, and three of sixty points of 8 KB.
  const dense = Array.from({ length: 40 }, (_, m) =>
    minuteOf(
      base + m,
      "q",
      "dense",
      Array.from({ length: 60 }, (_, s) => [said(m, s), m * 60 + s]),
    ),
  );
  const large = Array.from({ length: 3 }, (_, m) =>
    minuteOf(
      base + 100 + m,
      "q",
      "large",
      Array.from({ length: 60 }, (_, s) => [
        said(m, s),
        `${m * 60 + s}:${"x".repeat(8000)}`,
      ]) as never,
    ),
  );
  for (const upload of [...dense, ...large]) await synced({ generation, uploads: [upload] });
  for (const most of [500, 7, 10_000]) {
    const pages = await courseOf("strategy=q&name=dense&since=", most);
    const values = pages.flatMap((p) => p.points.map(([, v]) => v));
    expect(values).toEqual(Array.from({ length: 2400 }, (_, i) => 2399 - i));
    expect(pages.every((p) => p.points.length > 0)).toBe(true);
  }
  const largePages = await courseOf("strategy=q&name=large&since=");
  const largeValues = largePages.flatMap((p) =>
    p.points.map(([, v]) => Number(String(v).split(":")[0])),
  );
  expect(largeValues).toEqual(Array.from({ length: 180 }, (_, i) => 179 - i));
  expect(largePages.every((p) => p.points.length > 0)).toBe(true);
});

it("keeps whatever a figure holds, as the strategy said it, and no value too large", async () => {
  const { generation } = await begin();
  const base = generation * 2 ** 32 + 500;
  const minute = new Date(Date.now() - 3600_000).toISOString().slice(0, 16);
  const said: [string, unknown][] = [
    [`${minute}:10.000Z`, { title: "降息", link: "https://example.com/a" }],
    [`${minute}:20.000Z`, "平稳"],
  ];
  const tooLarge: [string, unknown][] = [[`${minute}:30.000Z`, "x".repeat(9000)]];
  await synced({
    generation,
    uploads: [
      minuteOf(base, "n", "news", said as [string, number][]),
      minuteOf(base + 1, "n", "big", tooLarge as [string, number][]),
    ],
  });
  const course = await get<Page>(`/engine/points?strategy=n&name=news&since=&most=10`);
  expect(course.points).toEqual([...said].reverse());
  const big = await valueOf("SELECT count(*) n FROM pointMinutes WHERE name = 'big'", "n");
  expect(big).toBe(0);
  // The strategy's page reads it too.
  const page = await w.call("/api/strategies/n/points?field=news&days=1", { as: owner });
  expect(page.status).toBe(200);
  const shown: unknown = await page.json();
  expect(shown).toEqual(said.map(([at, value]) => ({ at, value })));
});

it("forgets old minutes as far as a night's writes allow, and goes on the next night", async () => {
  const now = Date.now();
  const old = new Date(now - 9 * 86_400_000).getTime();
  // Twelve and a half thousand minutes of five figures, all older than a week.
  await w.db
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 12499)
       INSERT INTO pointMinutes SELECT 'many', 'funds' || (i % 5),
         substr(strftime('%Y-%m-%dT%H:%M:%fZ', (? + (i / 5) * 60000) / 1000.0, 'unixepoch'), 1, 16),
         '[]' FROM n`,
    )
    .bind(old)
    .run();
  const left = () => valueOf("SELECT count(*) n FROM pointMinutes WHERE strategy = 'many'", "n");
  const night = async (days: number) => {
    const three = new Date(now + days * 86_400_000);
    three.setUTCHours(3, 1, 0, 0);
    const worker = await w.mf.getWorker();
    await worker.scheduled({ cron: "* * * * *", scheduledTime: three });
  };
  await night(0);
  const afterOne = await left();
  expect(afterOne).toBe(2500);
  await night(1);
  const afterTwo = await left();
  expect(afterTwo).toBe(0);
});

it("forgets the minutes of points older than a week by their time, and only those", async () => {
  const now = Date.now();
  const minuteAgo = (days: number) => new Date(now - days * 86_400_000).toISOString().slice(0, 16);
  for (const days of [8, 7.5, 6, 1])
    await w.db
      .prepare("INSERT INTO pointMinutes VALUES ('p', 'funds', ?, '[]')")
      .bind(minuteAgo(days))
      .run();
  const hour = new Date(now - 8 * 86_400_000).toISOString().replace(/:.*/, ":00:00.000Z");
  await w.db.prepare("INSERT INTO metrics VALUES ('p', 'funds', ?, 1)").bind(hour).run();
  const three = new Date(now);
  three.setUTCHours(3, 1, 0, 0);
  const worker = await w.mf.getWorker();
  await worker.scheduled({ cron: "* * * * *", scheduledTime: three });
  const left = await w.db
    .prepare("SELECT minute FROM pointMinutes WHERE strategy = 'p' ORDER BY minute")
    .all();
  expect(left.results.map((r) => r.minute)).toEqual([minuteAgo(6), minuteAgo(1)]);
  const chart = await valueOf("SELECT count(*) n FROM metrics WHERE strategy = 'p'", "n");
  expect(chart).toBe(1);
  // By the minute alone, through its index: what it reads does not grow with what is kept.
  const plan = await w.db
    .prepare(
      "EXPLAIN QUERY PLAN DELETE FROM pointMinutes WHERE (strategy, name, minute) IN (SELECT strategy, name, minute FROM pointMinutes WHERE minute < ? ORDER BY minute LIMIT 1000)",
    )
    .bind(minuteAgo(7))
    .all();
  expect(JSON.stringify(plan.results)).toContain("pointMinutesByMinute");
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
