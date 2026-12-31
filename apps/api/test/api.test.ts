import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { SoftPasskey } from "../../../packages/shared/test/passkey.ts";
import { looker as watcher } from "../../../packages/strategy/test/samples.ts";
import type { Telling } from "@sunshine/shared/requests";
import type {
  Board,
  Metrics,
  OrderPage,
  People,
  StrategyPage,
  VersionPage,
} from "@sunshine/shared/views";
import { ROUTES } from "../src/index.ts";
import { TOOLS } from "../src/mcp.ts";
import {
  cookieOf,
  add,
  ask,
  ENGINE,
  join,
  ORIGIN,
  post,
  request,
  setUp,
  start,
  sync,
  tool,
  type Session,
  type Worker,
  later,
  writes,
} from "./worker.ts";

let w: Worker;
let owner: Session;
let viewer: Session;
let agent: string;
const message = (what: string) => ({
  ...{ tone: "note", what, of: "", lines: [], quote: null },
  open: { label: "去看", path: "/keys?use=k1" },
});
const json = async <T>(r: Promise<Response> | Response) => (await (await r).json()) as T;

beforeAll(async () => {
  w = await start();
  owner = await setUp(w);
  viewer = await join(w, await add(w, owner, "invite", "林晓"));
  agent = await add(w, owner, "addAgent", "claude");
  await tool(w, agent, "list_strategies");
}, 60_000);
afterAll(() => w.mf.dispose());

describe("who may do what", () => {
  it("every endpoint serves the roles it names and refuses the rest", async () => {
    const as = { owner, viewer, agent, engine: ENGINE, anyone: undefined };
    for (const r of ROUTES)
      for (const [role, who] of Object.entries(as)) {
        // Ending the session here would log the test out.
        if (r.path === "/api/session/end") continue;
        const res = await w.call(r.path.replace(":id", "none"), {
          ...(r.method === "post" ? post({}) : {}),
          ...(who ? { as: who } : {}),
        });
        const refused =
          res.status === 401 ||
          (res.status === 403 && (await res.clone().text()).includes("没有这个权限"));
        expect(`${role} ${r.path} ${refused}`).toBe(
          `${role} ${r.path} ${!r.roles.includes(role as never)}`,
        );
        await res.arrayBuffer();
      }
  });
  it("only the owner writes: every write but signing in and sending what one holds", () => {
    const open = new Set([
      "/api/session/challenge",
      "/api/session",
      "/api/session/end",
      "/api/setup/options",
      "/api/setup",
      "/api/invite/options",
      "/api/invite",
      // The engine's signing in, with its credential.
      "/engine/session",
    ]);
    for (const r of ROUTES.filter((r) => r.method === "post" && !open.has(r.path)))
      expect([["owner"], ["engine"], ["agent"]]).toContainEqual(r.roles);
    for (const t of Object.values(TOOLS)) expect(t.roles).toEqual(["agent"]);
  });
  it("a write sent from another site is refused though the cookie comes with it", async () => {
    const r = await w.call("/api/requests", {
      ...post({}),
      as: owner,
      headers: { origin: "https://evil.test" },
    });
    expect(r.status).toBe(403);
  });
  it("the setup code works once", async () => {
    expect(
      (await w.call("/api/setup/options", post({ code: "the-code-a-human-typed-once-000000" })))
        .status,
    ).toBe(409);
  });
  it("a wrong setup code makes no owner", async () => {
    const fresh = await start();
    const wrong = "not-the-code-a-human-typed-0000000";
    const options = await fresh.call("/api/setup/options", post({ code: wrong }));
    expect(options.status).toBe(403);
    expect(await options.text()).toContain("设置码不对");
    const key = await SoftPasskey.create("sunshine.test", ORIGIN);
    const response = await key.register("no-challenge-was-given");
    expect((await fresh.call("/api/setup", post({ code: wrong, response }))).status).toBe(403);
    expect(await json(fresh.call("/api/me"))).toMatchObject({ role: "anyone", setup: true });
    await fresh.mf.dispose();
  });
  it("a name is used once, an agent's and a viewer's alike", async () => {
    for (const kind of ["addAgent", "invite"] as const)
      for (const name of ["claude", "林晓"]) {
        const again = await json<Record<string, unknown>>(ask(w, owner, request(kind, name)));
        expect(again).toMatchObject({ state: "failed", answer: "这个名字已经用了" });
        expect(again.secret).toBeUndefined();
      }
  });
  it("signed out, the session is over for good", async () => {
    const guest = await join(w, await add(w, owner, "invite", "走了的人"));
    expect((await w.call("/api/board", { as: guest })).status).toBe(200);
    expect((await w.call("/api/session/end", { ...post({}), as: guest })).status).toBe(200);
    // The cookie it had changes nothing any more, also for whoever kept a copy; and reads nothing
    // once the few minutes are over for which a browser remembers who it was.
    expect((await writes(w, guest)).status).toBe(401);
    expect((await w.call("/api/board", { as: later(guest) })).status).toBe(401);
  });
  it("an invitation is used once", async () => {
    const token = await add(w, owner, "invite", "Ken");
    await join(w, token);
    expect((await w.call("/api/invite/options", post({ token }))).status).toBe(404);
  });
});

describe("what the owner asks", () => {
  it("is refused without the passkey, with another's, and when one field was changed after signing", async () => {
    const r = request("lift", "engine");
    const send = (assertion: unknown, req = r) =>
      w.call("/api/requests", {
        ...post({ request: req, assertion, sealed: null, locked: null }),
        as: owner,
      });
    expect((await send(null)).status).toBe(403);
    expect((await send(await viewer.key.sign(r))).status).toBe(403);
    expect(
      (await send(await (await SoftPasskey.create("sunshine.test", ORIGIN)).sign(r))).status,
    ).toBe(403);
    expect((await send(await owner.key.sign(r), { ...r, id: crypto.randomUUID() })).status).toBe(
      403,
    );
    expect((await send(await owner.key.sign(r))).status).toBe(200);
  });
  it("a signature on an order made on another site does not count", async () => {
    const r = request("signOrder", "1", {
      hash: "0".repeat(64),
      signedAt: new Date().toISOString(),
    });
    const sealed = { key: "k", iv: "i", data: "d" };
    const from = async (origin: string) =>
      (
        await w.call("/api/requests", {
          ...post({ request: r, assertion: await owner.key.sign(r, origin), sealed, locked: null }),
          as: owner,
        })
      ).status;
    expect(await from("https://sign.sunshine.test")).toBe(403);
    expect(await from(ORIGIN)).toBe(200);
  });
  it("a trade key is kept locked for the owner alone, and goes when the engine drops the key", async () => {
    const add = (secret: string) =>
      request("addKey", crypto.randomUUID(), {
        name: "主账户",
        secret,
        capability: "okx",
        signedAt: new Date().toISOString(),
      });
    const [trade, read] = [add("trade"), add("read")];
    for (const r of [trade, read]) expect((await ask(w, owner, r)).status).toBe(200);
    // What a key is for its exchange says, and this one has no such key.
    expect((await ask(w, owner, add("constructor"))).status).toBe(400);
    const path = `/api/keys/${trade.target}/locked`;
    expect(await json(w.call(path, { as: owner }))).toMatchObject({ data: "locked" });
    expect((await w.call(path, { as: viewer })).status).toBe(403);
    expect((await w.call(`/api/keys/${read.target}/locked`, { as: owner })).status).toBe(404);
    // The engine is handed what was sealed for it, and never the locked key.
    expect(JSON.stringify(await sync(w))).not.toContain("locked");
    const said = (rev: number, state: string) => ({
      rev,
      kind: "key",
      data: {
        id: trade.target,
        state,
        name: "主账户",
        secret: "trade",
        capability: "okx",
        account: "1",
      },
    });
    await sync(w, [said(900, "usable")]);
    const page = (await json(w.call("/api/keys", { as: owner }))) as { keys: { id: string }[] };
    expect(page.keys.map((k) => k.id)).toEqual([trade.target]);
    await sync(w, [said(901, "removed")]);
    expect((await w.call(path, { as: owner })).status).toBe(404);
    expect(await json(w.call("/api/keys", { as: owner }))).toMatchObject({ keys: [] });
  });
  it("the emergency stop waits a day for the engine, and nothing else may", async () => {
    const long = 80_000;
    expect((await ask(w, owner, request("rejectOrder", "9", {}, long))).status).toBe(400);
    const r = request("stop", "engine", {}, long);
    expect((await ask(w, owner, r)).status).toBe(200);
    const stopping = async () =>
      ((await json(w.call("/api/board", { as: owner }))) as { stopping: boolean }).stopping;
    expect(await stopping()).toBe(true);
    await sync(w, [{ rev: 0, kind: "answer", data: { id: r.id, ok: true, text: "" } }]);
    expect(await stopping()).toBe(false);
  });
  it("reaches the engine once and shows what the engine answered", async () => {
    const r = request("stop", "engine");
    expect(await json(ask(w, owner, r))).toMatchObject({ state: "waiting" });
    expect(await json(ask(w, owner, r))).toMatchObject({ state: "waiting" });
    const { requests } = await sync(w);
    expect(requests.filter((q) => (q.request as { id: string }).id === r.id)).toHaveLength(1);
    await sync(w, [{ rev: 1, kind: "answer", data: { id: r.id, ok: false, text: "已经停止了" } }]);
    expect(await json(w.call(`/api/requests/${r.id}`, { as: owner }))).toMatchObject({
      state: "failed",
      answer: "已经停止了",
    });
    expect((await sync(w)).requests.some((q) => (q.request as { id: string }).id === r.id)).toBe(
      false,
    );
  });
  it("past its deadline is not handed to the engine, and an answer that comes late still counts", async () => {
    const r = request("stop", "engine");
    await ask(w, owner, r);
    await w.db
      .prepare("UPDATE requests SET deadline = '2026-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(r.id)
      .run();
    expect((await sync(w)).requests.some((q) => (q.request as { id: string }).id === r.id)).toBe(
      false,
    );
    expect(await json(w.call(`/api/requests/${r.id}`, { as: owner }))).toMatchObject({
      state: "expired",
    });
    await sync(w, [{ rev: 2, kind: "answer", data: { id: r.id, ok: true, text: "" } }]);
    expect(await json(w.call(`/api/requests/${r.id}`, { as: owner }))).toMatchObject({
      state: "applied",
    });
  });
});

describe("an agent", () => {
  it("submits a version; the same files again are the same version, a change is the next one", async () => {
    const first = await tool(w, agent, "submit_package", {
      files: watcher(),
      note: "第一版：监控波动率",
    });
    expect(first.text).toContain('"version":"vol-watch@1","state":"submitted"');
    expect(
      (await tool(w, agent, "submit_package", { files: watcher(), note: "又发一次" })).text,
    ).toContain("vol-watch@1");
    const changed = {
      ...watcher(),
      "strategy.ts": `${watcher()["strategy.ts"]}// 看过了\n`,
    };
    expect(
      (
        await tool(w, agent, "submit_package", {
          files: changed,
          base: "vol-watch@1",
          note: "多写一行日志",
        })
      ).text,
    ).toContain("vol-watch@2");
    // Nobody has decided on either yet.
    expect(await json(w.call("/api/versions", { as: viewer }))).toEqual([]);
    const page = await json<VersionPage>(w.call("/api/versions/vol-watch@2", { as: viewer }));
    expect(page.version).toMatchObject({ author: "claude", n: 2, base: "vol-watch@1" });
    expect(page.against?.id).toBe("vol-watch@1");
  });
  it("hears everything wrong with a package, and nothing is stored", async () => {
    const r = await tool(w, agent, "submit_package", {
      files: { ...watcher(), "manifest.json": "{}" },
      note: "坏的包",
    });
    expect(r).toMatchObject({ error: true });
    expect((await sync(w)).packages).toHaveLength(2);
  });
  it("cannot take the name of another strategy, nor a name or a note of nothing", async () => {
    const as = (id: string, name: string) => {
      const files = watcher();
      const manifest = { ...JSON.parse(files["manifest.json"]!), id, name };
      return { ...files, "manifest.json": JSON.stringify(manifest) };
    };
    const real = (JSON.parse(watcher()["manifest.json"]!) as { name: string }).name;
    const send = (files: object, note = "看着一样") =>
      tool(w, agent, "submit_package", { files, note });
    expect((await send(as("fake", real))).text).toContain("is taken by vol-watch");
    expect((await send(as("fake", ` ${real} `))).text).toContain("is taken by vol-watch");
    expect((await send(as("blank", "   "))).error).toBe(true);
    expect((await send(as("quiet", "安静"), "    ")).error).toBe(true);
    expect((await sync(w)).packages).toHaveLength(2);
  });
  it("cannot change a version already submitted", async () => {
    await expect(
      w.db.prepare("UPDATE versions SET files = '{}' WHERE id = 'vol-watch@1'").run(),
    ).rejects.toThrow("never changes");
  });
  it("removed, its credential stops at once and what it submitted stays", async () => {
    const codex = await add(w, owner, "addAgent", "codex");
    expect((await tool(w, codex, "guide")).error).toBe(false);
    const { agents } = await json<People>(w.call("/api/people", { as: owner }));
    const id = agents.find((a) => a.name === "codex")!.id;
    expect(await json(ask(w, owner, request("removeAgent", id)))).toMatchObject({
      state: "applied",
    });
    expect((await tool(w, codex, "guide")).text).toContain("401");
  });
  it("whose credential was never used in time cannot use it", async () => {
    const late = await add(w, owner, "addAgent", "late");
    await w.db
      .prepare("UPDATE agents SET deadline = '2026-01-01T00:00:00.000Z' WHERE name = 'late'")
      .run();
    expect((await tool(w, late, "guide")).text).toContain("401");
  });
});

it("the page of a version is for whoever reads, and comes apart from the rest", async () => {
  const at = "/api/versions/vol-watch@1/page";
  expect(await json(w.call(at, { as: viewer }))).toEqual({ html: watcher()["page.html"] });
  expect((await w.call("/api/versions/none@1/page", { as: viewer })).status).toBe(404);
  expect((await w.call(at)).status).toBe(401);
});

describe("what the engine reports", () => {
  const at = new Date().toISOString();
  const strategy = (rev: number, state: string) => ({
    rev,
    kind: "strategy",
    data: { id: "vol-watch", name: "监控", state, params: {}, report: {}, updatedAt: at },
  });
  const uploads = [
    strategy(10, "running"),
    {
      rev: 11,
      kind: "transition",
      data: {
        machine: "strategyRun",
        id: "vol-watch",
        seq: 1,
        event: "HEARTBEAT",
        from: "starting",
        to: "running",
        at,
      },
    },
    { rev: 12, kind: "metric", data: { strategy: "vol-watch", name: "iv", at, value: 52.4 } },
    {
      rev: 13,
      kind: "log",
      data: { strategy: "vol-watch", version: "vol-watch@1", at, level: "info", text: "看过了" },
    },
    {
      rev: 14,
      kind: "version",
      data: {
        id: "vol-watch@1",
        state: "current",
        blocked: "",
        dropped: [],
        result: 12.5,
        display: true,
      },
    },
    {
      rev: 15,
      kind: "notice",
      data: {
        id: "n1",
        topic: "strategy",
        asks: false,
        message: message("开始运行"),
        about: null,
        at,
      },
    },
    {
      rev: 16,
      kind: "notice",
      data: { id: "n2", topic: "code", asks: true, message: message("等你审核"), about: null, at },
    },
    {
      rev: 17,
      kind: "notice",
      data: { id: "n3", topic: "key", asks: false, message: message("快被停用"), about: null, at },
    },
  ];
  it("sent twice is stored once, and an older report never replaces a newer one", async () => {
    await sync(w, uploads);
    await sync(w, uploads);
    await sync(w, [strategy(9, "starting")]);
    const page = await json<StrategyPage>(w.call("/api/strategies/vol-watch", { as: viewer }));
    expect(page.strategy?.state).toBe("running");
    expect(page.steps).toHaveLength(1);
    expect(
      (await json<Metrics>(w.call("/api/strategies/vol-watch/metrics", { as: viewer }))).iv,
    ).toEqual({ at: [at.replace(/:.*/, ":00:00.000Z")], value: [52.4] });
    expect(page.versions.find((v) => v.id === "vol-watch@1")).toMatchObject({
      state: "current",
      result: 12.5,
    });
    expect(await json(w.call("/api/logs/vol-watch", { as: owner }))).toHaveLength(1);
    // What asks for a decision waits among the approvals and is no news.
    // What is said of keys is the owner's alone.
    const heard = async (as: Session) => json<{ id: string }[]>(w.call("/api/notices", { as }));
    expect((await heard(owner)).map((n) => n.id)).toContain("n3");
    for (const as of [owner, viewer])
      expect((await heard(as)).filter((n) => n.id !== "n3" || as === viewer)).toMatchObject([
        { topic: "alert", message: { what: "引擎连上了" } },
        { id: "n1" },
      ]);
  });
  it("what a strategy has is one figure a day, its last, by the reader's own midnight", async () => {
    const funds = { metric: "funds", coin: "BTC", now: 0.03 };
    const said = (rev: number, at: string, value: number) => ({
      rev,
      kind: "metric",
      data: { strategy: "vol-watch", name: "funds", at, value },
    });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const before = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    await sync(w, [
      { ...strategy(20, "running"), data: { ...strategy(20, "running").data, funds } },
      said(21, `${before}T10:00:00.000Z`, 0.01),
      said(22, `${before}T17:05:00.000Z`, 0.02),
      said(23, `${before}T17:50:00.000Z`, 0.03),
    ]);
    const read = (offset: number) => json(w.call(`/api/funds?offset=${offset}`, { as: viewer }));
    expect(await read(0)).toEqual({ "vol-watch": [{ day: before, value: 0.03 }] });
    // In Beijing 17:00 UTC is already the next day.
    expect(await read(480)).toEqual({
      "vol-watch": [
        { day: before, value: 0.01 },
        { day: yesterday, value: 0.03 },
      ],
    });
    expect((await w.call("/api/funds?offset=x", { as: viewer })).status).toBe(400);
  });
  it("has an emergency stop before whatever else waits", async () => {
    for (let i = 0; i < 7; i++) await ask(w, owner, request("rejectOrder", String(2000 + i)));
    const stop = request("stop", "engine");
    await ask(w, owner, stop);
    const { requests } = await sync(w);
    const id = (r: { request: unknown }) => (r.request as { id: string }).id;
    expect(id(requests[0]!)).toBe(stop.id);
    // The rest comes as the first are answered.
    let rev = 100;
    const answered = new Set<string>();
    for (let left = requests; left.length; left = (await sync(w)).requests) {
      left.forEach((r) => answered.add(id(r)));
      await sync(
        w,
        left.map((r) => ({
          rev: rev++,
          kind: "answer",
          data: { id: id(r), ok: true, text: "" },
        })),
      );
    }
    expect(answered.size).toBeGreaterThanOrEqual(8);
  });
  it("says whom it knows: an older one says nothing, and another's key is not the owner's", async () => {
    const engine = { stop: "running", sealKey: "k", version: "3" };
    let rev = 500;
    const knows = async (data: object) => {
      await sync(w, [{ rev: rev++, kind: "engine", data: { ...engine, ...data } }]);
      return (await json<Board>(w.call("/api/board", { as: owner }))).knowsOwner;
    };
    expect(await knows({})).toBe(false);
    expect(await knows({ owner: [viewer.key.id] })).toBe(false);
    expect(await knows({ owner: [owner.key.id] })).toBe(true);
  });
  it("stops: the console says the engine is offline, and online again after its next call", async () => {
    await w.db.prepare("UPDATE engineLink SET lastSeen = '2026-01-01T00:00:00.000Z'").run();
    expect((await json<Board>(w.call("/api/board", { as: viewer }))).link.state).toBe("offline");
    await sync(w);
    expect((await json<Board>(w.call("/api/board", { as: viewer }))).link.state).toBe("online");
  });
});

describe("an order the owner signed", () => {
  const PAST = "2026-01-01T00:00:00.000Z";
  let rev = 3000;
  const waits = async (id: string) => {
    const at = new Date().toISOString();
    const data = { id, strategy: "vol-watch", state: "waiting", createdAt: at };
    await sync(w, [{ rev: rev++, kind: "order", data }]);
  };
  const signs = async (id: string) => {
    const signedAt = new Date().toISOString();
    const r = request("signOrder", id, { hash: "0".repeat(64), signedAt });
    expect((await ask(w, owner, r)).status).toBe(200);
    return r;
  };
  const signed = async (id: string) => {
    const board = await json<Board>(w.call("/api/board", { as: owner }));
    const page = await json<OrderPage>(w.call(`/api/orders/${id}`, { as: owner }));
    expect(page.signed).toBe(board.signed.includes(id));
    return page.signed;
  };
  it("is not offered to be signed again while the engine has not answered, and is once it has", async () => {
    await waits("signed-1");
    expect(await signed("signed-1")).toBe(false);
    const r = await signs("signed-1");
    expect(await signed("signed-1")).toBe(true);
    // The engine did not take the signature: the order waits as before, to be signed again.
    await sync(w, [
      { rev: rev++, kind: "answer", data: { id: r.id, ok: false, text: "签名太旧" } },
    ]);
    expect(await signed("signed-1")).toBe(false);
  });
  it("signed as the engine went silent, stays signed past the deadline until the engine is back", async () => {
    await waits("signed-2");
    const r = await signs("signed-2");
    await w.db.prepare("UPDATE requests SET deadline = ? WHERE id = ?").bind(PAST, r.id).run();
    await w.db.prepare("UPDATE engineLink SET lastSeen = ?").bind(PAST).run();
    // Nobody knows whether the engine had it before it went silent.
    expect(await signed("signed-2")).toBe(true);
    expect(await json(w.call(`/api/requests/${r.id}`, { as: owner }))).toMatchObject({
      state: "expired",
    });
    // Back, it is handed nothing that is past its deadline: it never had it.
    await sync(w);
    expect(await signed("signed-2")).toBe(false);
  });
  it("are listed of one strategy, and of all where none is named", async () => {
    const list = async (query: string) => {
      const found = await json<{ id: string }[]>(w.call(`/api/orders${query}`, { as: owner }));
      return found.map((o) => o.id);
    };
    const every = await list("");
    expect(every.length).toBeGreaterThan(0);
    expect(await list("?strategy=")).toEqual(every);
    expect(await list("?strategy=nobody")).toEqual([]);
  });
  it("is called by the version that asked for it, as that version is called everywhere", async () => {
    const files = watcher();
    const manifest = { ...JSON.parse(files["manifest.json"]!), id: "asker", name: "提单的" };
    const sent = { ...files, "manifest.json": JSON.stringify(manifest) };
    // Two drafts, and the owner approved the second: it is the first version.
    for (const note of ["第一稿的说明", "第二稿的说明"]) {
      const code = `${files["strategy.ts"]}// ${note}\n`;
      await tool(w, agent, "submit_package", { files: { ...sent, "strategy.ts": code }, note });
    }
    const said = { blocked: "", dropped: [], result: null, display: false };
    const at = new Date().toISOString();
    const order = { strategy: "asker", state: "waiting", createdAt: at };
    await sync(w, [
      {
        rev: rev++,
        kind: "version",
        data: { id: "asker@2", state: "current", release: 1, ...said },
      },
      { rev: rev++, kind: "order", data: { ...order, id: "asked-1", version: "asker@2" } },
      { rev: rev++, kind: "order", data: { ...order, id: "asked-2", version: "asker@9" } },
    ]);
    const page = (id: string) => json<OrderPage>(w.call(`/api/orders/${id}`, { as: viewer }));
    const known = await page("asked-1");
    expect(known.version).toEqual({ release: 1, draft: null });
    // Of a version nothing is kept of, nothing is said.
    const unknown = await page("asked-2");
    expect(unknown.version).toBeNull();
  });
  it("that does not exist is not found", async () => {
    const none = await w.call("/api/orders/none", { as: owner });
    expect(none.status).toBe(404);
    expect(await none.text()).toContain("没有这张订单");
  });
});

describe("what the owner decides on a strategy", () => {
  /** A package of its own, so that nothing here leans on what another test left. */
  const submitted = async (id: string, name: string) => {
    const files = watcher();
    const manifest = { ...JSON.parse(files["manifest.json"]!), id, name };
    const sent = { ...files, "manifest.json": JSON.stringify(manifest) };
    const r = await tool(w, agent, "submit_package", { files: sent, note: "新的一版" });
    expect(r.text).toContain(`"version":"${id}@1"`);
    return `${id}@1`;
  };
  const answer = (id: string, ok: boolean, text = "") =>
    sync(w, [{ rev: 0, kind: "answer", data: { id, ok, text } }]);
  it("the reason a version was rejected for reaches the agent and whoever reads its page", async () => {
    const id = await submitted("turned-down", "被退回的");
    const page = () => json<VersionPage>(w.call(`/api/versions/${id}`, { as: viewer }));
    const r = request("rejectVersion", id, { reason: "一次花得太多，改小" });
    expect((await ask(w, owner, r)).status).toBe(200);
    // Not before the engine has done it.
    expect((await page()).reason).toBe("");
    await answer(r.id, true);
    expect((await page()).reason).toBe("一次花得太多，改小");
    const read = await tool(w, agent, "read_version", { version: id });
    expect(JSON.parse(read.text)).toMatchObject({ reason: "一次花得太多，改小" });
  });
  it("the parameters set are listed with their time once the engine has set them, and not when it refused", async () => {
    await submitted("tuned", "调过的");
    const params = async () =>
      (await json<StrategyPage>(w.call("/api/strategies/tuned", { as: viewer }))).params;
    const before = new Date().toISOString();
    const set = request("setParams", "tuned", { params: { budget: 0.002, coin: "BTC" } });
    expect((await ask(w, owner, set)).status).toBe(200);
    const after = new Date().toISOString();
    expect(await params()).toEqual([]);
    await answer(set.id, true);
    const refused = request("setParams", "tuned", { params: { budget: 9 } });
    expect((await ask(w, owner, refused)).status).toBe(200);
    await answer(refused.id, false, "超出了范围");
    const listed = await params();
    expect(listed.map((p) => [p.name, p.value])).toEqual([
      ["budget", 0.002],
      ["coin", "BTC"],
    ]);
    for (const p of listed) expect(p.at >= before && p.at <= after).toBe(true);
  });
});

describe("an agent telling a strategy something", () => {
  /** The engine's part: it takes what was said to `strategy` and answers it. */
  const hears = async (strategy: string, ok: boolean, text: string) => {
    const told = async () => {
      const { requests } = await sync(w);
      const all = requests.map((r) => r.request as Telling);
      return all.find((r) => r.kind === "tell" && r.target === strategy) ?? null;
    };
    await expect.poll(told).not.toBeNull();
    const telling = (await told())!;
    await sync(w, [{ rev: 0, kind: "answer", data: { id: telling.id, ok, text } }]);
    return telling;
  };
  const message = { coin: "BTC", why: "波动率到了" };
  const tells = (strategy: string) =>
    tool(w, agent, "tellStrategy", { strategy, action: "propose", message });
  it("is told it was heard once the engine has handed its words over, under its own name", async () => {
    const [answer, telling] = await Promise.all([tells("listens"), hears("listens", true, "")]);
    expect(answer.error).toBe(false);
    expect(JSON.parse(answer.text)).toEqual({
      heard: true,
      next: "Read read_logs and read_orders to see what the strategy made of it.",
    });
    expect(telling).toMatchObject({ from: "claude", action: "propose", message });
  });
  it("hears why when the engine did not take its words", async () => {
    const why = "listens-not has no action propose for an agent";
    const [answer] = await Promise.all([tells("listens-not"), hears("listens-not", false, why)]);
    expect(answer).toEqual({ text: why, error: true });
  });
});

it("a viewer removed changes nothing from then on, and reads nothing a few minutes later", async () => {
  const { viewers } = await json<People>(w.call("/api/people", { as: owner }));
  await ask(w, owner, request("removeViewer", viewers.find((v) => v.name === "林晓")!.id));
  expect((await writes(w, viewer)).status).toBe(401);
  expect((await w.call("/api/board", { as: later(viewer) })).status).toBe(401);
});
it("signs in again with the passkey, and a challenge is answered once", async () => {
  const asked = await w.call("/api/session/challenge", post({}));
  // What the browser keeps of the question comes back with the answer.
  const kept = { headers: { cookie: cookieOf(asked) } };
  const { challenge } = await json<{ challenge: string }>(Promise.resolve(asked));
  const a = await owner.key.assert(challenge);
  const signedIn = await w.call("/api/session", { ...post(a), ...kept });
  const session = signedIn.headers.getSetCookie().find((c) => c.includes("session_token="));
  expect(session).toMatch(/^__Secure-sunshine\.session_token=\S+;/);
  for (const part of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"])
    expect(session!.split("; ")).toContain(part);
  // No domain: it is sent to this host alone.
  expect(session).not.toMatch(/domain=/i);
  expect((await w.call("/api/session", { ...post(a), ...kept })).status).toBe(400);
  // And without what the browser keeps, nothing was asked.
  expect((await w.call("/api/session", post(a))).status).toBe(400);
});
it("the guide shows the example the engine's tests run, and it passes the check it tells of", async () => {
  const guide = (await tool(w, agent, "guide")).text;
  const { example, types } = await import("../src/example.ts");
  const { parts } = await import("../scripts/write-example.ts");
  expect({ example, types }).toEqual(parts());
  for (const text of [...Object.values(example), types]) expect(guide).toContain(text);
  expect(
    JSON.parse((await tool(w, agent, "check_package", { files: example })).text),
  ).toMatchObject({ ok: true, "types.d.ts": expect.stringContaining("alertIv: number") });
});
it("drafts wait side by side; the last leads, and of one the engine forgot nothing is kept", async () => {
  const draft = (words: string) => {
    const files = watcher();
    const manifest = { ...JSON.parse(files["manifest.json"]!), id: "drafts", name: "几稿" };
    const code = `${files["strategy.ts"]}// ${words}\n`;
    return { ...files, "manifest.json": JSON.stringify(manifest), "strategy.ts": code };
  };
  for (const words of ["一", "二", "三"])
    await tool(w, agent, "submit_package", { files: draft(words), note: `第${words}稿的说明` });
  const waiting = async () => {
    const { versions } = await json<Board>(w.call("/api/board", { as: owner }));
    return versions.filter((v) => v.package === "drafts").map((v) => v.id);
  };
  const page = (n: number) => w.call(`/api/versions/drafts@${n}`, { as: owner });
  // Where the owner begins is the last; the others are found from its page.
  expect(await waiting()).toEqual(["drafts@3"]);
  const first = await json<VersionPage>(page(1));
  expect(first.drafts.map((d) => [d.id, d.note])).toEqual([
    ["drafts@1", "第一稿的说明"],
    ["drafts@2", "第二稿的说明"],
    ["drafts@3", "第三稿的说明"],
  ]);
  expect(first.version.release).toBeNull();

  // The second was approved: the engine says which version it is, and forgets the first.
  const said = (id: string, state: string, release: number | null, nth: number | null = null) => ({
    id,
    ...{ state, release, blocked: "", dropped: [], result: null, display: false },
    draft: nth === null ? null : { of: 2, nth },
  });
  const at = new Date().toISOString();
  const moved = { machine: "packageVersion", id: "drafts@1", seq: 1, at };
  await sync(w, [
    { rev: 9001, kind: "version", data: said("drafts@2", "current", 1) },
    {
      rev: 9002,
      kind: "transition",
      data: { ...moved, event: "LATER_APPROVED", from: "submitted", to: "dropped" },
    },
    { rev: 9003, kind: "version", data: said("drafts@1", "dropped", null) },
    { rev: 9004, kind: "version", data: said("drafts@3", "submitted", null, 1) },
  ]);
  expect((await page(1)).status).toBe(404);
  const steps = "SELECT COUNT(*) n FROM transitions WHERE id = 'drafts@1'";
  expect(await w.db.prepare(steps).first("n")).toBe(0);
  const second = await json<VersionPage>(page(2));
  expect(second.version).toMatchObject({ n: 2, release: 1, draft: null, state: "current" });
  // What the engine says a draft is called is what its page is given.
  expect(second.drafts.map((d) => d.draft)).toEqual([{ of: 2, nth: 1 }]);
  // The one handed in after it waits on.
  expect(second.drafts.map((d) => d.id)).toEqual(["drafts@3"]);
  expect(await waiting()).toEqual(["drafts@3"]);
});
