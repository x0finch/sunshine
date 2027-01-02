// As much stored as there can be, and a call of every endpoint and tool, for `cost.test.ts` and
// `cpu.ts`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { secretHash, toBase64Url } from "@sunshine/shared/bytes";
import { MAX_PACKAGE_BYTES } from "@sunshine/strategy/package";
import { MAX_PAGE_BYTES } from "@sunshine/strategy/page";
import { SoftPasskey } from "../../../packages/shared/test/passkey.ts";
import { SoftPhone } from "../../../packages/shared/test/phone.ts";
import * as h from "./worker.ts";

export type Call = { url: string; init: RequestInit & { as?: h.Session | string } };
export interface Case {
  name: string;
  calls: (n: number) => Promise<Call[]>;
}

const example = (id: string) =>
  Object.fromEntries(
    ["strategy.ts", "manifest.json", "page.html"].flatMap((f) => {
      try {
        const at = new URL(`../../engine/packages/${id}/${f}`, import.meta.url);
        return [[f, readFileSync(fileURLToPath(at.href), "utf8")]];
      } catch {
        return [];
      }
    }),
  );
/** A strategy's package of a given size; the example is about 10 KB, the most is 128 KB of code and 256 KB of page. */
const sized = (id: string, name: string, bytes: number, salt: string) => {
  const f = example("call-buyer");
  f["manifest.json"] = JSON.stringify({ ...JSON.parse(f["manifest.json"]!), id, name });
  const line = `// ${salt} "why" \\ ${"x".repeat(60)}\n`;
  f["strategy.ts"] += line;
  if (!bytes) return f;
  const fill = (name: string, to: number) =>
    (f[name] += line.repeat(Math.floor((to - f[name]!.length - 4000) / line.length)));
  fill("strategy.ts", bytes);
  fill("page.html", MAX_PAGE_BYTES);
  return f;
};

let rev = 10_000;
const HOUR = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const said = (text: string) => ({
  ...{ tone: "says", what: "策略消息", of: "期权波动率监控", lines: [] },
  ...{
    quote: { from: "策略说的，平台没有核对", text },
    open: { label: "看策略", path: "/strategies/x" },
  },
});

/** A phone as it is turned on, with keys that are real. */
async function phone(): Promise<Record<string, string>> {
  const { endpoint, keys } = new SoftPhone();
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer;
  const { d } = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const publicKey = toBase64Url(new Uint8Array(raw));
  return { endpoint, ...keys, publicKey, privateKey: d! };
}

export async function fill(w: h.Worker) {
  const owner = await h.setUp(w);
  const agent = await h.add(w, owner, "addAgent", "claude");
  await h.tool(w, agent, "list_strategies");
  const put = async (sql: string, rows: unknown[][]) => {
    for (let i = 0; i < rows.length; i += 50)
      await w.db.batch(rows.slice(i, i + 50).map((r) => w.db.prepare(sql).bind(...r)) as never);
  };
  const V =
    "INSERT INTO versions (id, package, type, n, hash, author, base, note, files, createdAt, state) VALUES (?,?,?,?,?,'claude',?,?,?,?,?)";
  // Ten strategies with a hundred versions each; one of them as large as a package may be.
  for (let s = 0; s < 10; s++) {
    const id = `strategy-${s}`;
    const rows = Array.from({ length: s < 2 ? 100 : 3 }, (_, i) => {
      const f = sized(id, `策略 ${s}`, s === 1 && i > 96 ? MAX_PACKAGE_BYTES - 2000 : 0, `v${i}`);
      const last = s < 2 ? 98 : 1;
      return [
        `${id}@${i + 1}`,
        id,
        "strategy",
        i + 1,
        `${s}-${i}`,
        `${id}@${i}`,
        "把买卖之间的等待时间改长一点，避免来回交易",
        JSON.stringify(f),
        ago((200 - i) * HOUR),
        i === last ? "current" : i > last ? "submitted" : "retired",
      ];
    });
    await put(V, rows);
  }
  const R = "INSERT INTO records VALUES (?,?,?,?,?,?,?)";
  await put(
    R,
    Array.from({ length: 10 }, (_, s) => [
      "strategy",
      `strategy-${s}`,
      s + 1,
      `strategy-${s}`,
      "running",
      null,
      JSON.stringify({
        id: `strategy-${s}`,
        name: `策略 ${s}`,
        state: "running",
        version: `strategy-${s}@99`,
        funds: { metric: "funds", coin: "BTC", now: 0.03 },
        params: { capital: 0.02, budget: 0.001, buyBelow: 55, takeProfit: 50 },
        overview: [{ label: "资金", value: 0.03, unit: "BTC" }],
        keys: { trade: crypto.randomUUID(), read: crypto.randomUUID() },
        report: Object.fromEntries(
          // One of them holds as much as a state may.
          Array.from({ length: s === 1 ? 2000 : 30 }, (_, i) => [
            `k${i}`,
            Array.from({ length: 20 }, (_, j) => j * 1.5),
          ]),
        ),
      }),
    ]),
  );
  await put(
    R,
    Array.from({ length: 1000 }, (_, i) => [
      "order",
      String(1000 + i),
      i + 1,
      `strategy-${i % 10}`,
      i > 989 ? "waiting" : "filled",
      ago((1000 - i) * HOUR),
      JSON.stringify({
        id: String(1000 + i),
        state: i > 989 ? "waiting" : "filled",
        strategy: `strategy-${i % 10}`,
        version: "strategy-0@99",
        kind: "open",
        why: "平值波动率低于门槛，买入看涨期权。".repeat(5),
        shown: {
          capability: "okx",
          position: "开仓",
          estimate: [["折合", "0.02 BTC"]],
          request: {
            method: "POST",
            url: "https://www.okx.com/api/v5/trade/order",
            body: JSON.stringify({ instId: "BTC-USD-270122-100000-C", px: "0.05", sz: "2" }),
          },
        },
        hash: "f".repeat(64),
        createdAt: ago((1000 - i) * HOUR),
        note: "",
        fill: "2 张，均价 0.05 BTC",
        windowEnds: ago(0),
      }),
    ]),
  );
  await put(
    "INSERT INTO notices (id, topic, asks, text, message, state, at, due) VALUES (?1, 'alert', ?2, '', ?3, 'sent', ?4, ?4)",
    Array.from({ length: 2000 }, (_, i) => [
      `n${i}`,
      i % 3 === 0 ? 1 : 0,
      JSON.stringify(said("BTC 平值波动率升到 98.0%，超过了 65%".repeat(4))),
      ago(i * HOUR),
    ]),
  );
  for (let i = 0; i < 5; i++) await w.call("/api/phones", { ...h.post(await phone()), as: owner });
  await put(
    "INSERT INTO pushes (id, notice, phone, state, due) SELECT ?1, ?1, id, 'sent', ?2 FROM phones LIMIT 1",
    Array.from({ length: 2000 }, (_, i) => [`n${i}`, ago(i * HOUR)]),
  );
  const keyIds = Array.from({ length: 20 }, () => crypto.randomUUID());
  await put(
    R,
    keyIds.map((id, i) => [
      "key",
      id,
      i + 1,
      null,
      "usable",
      ago(HOUR),
      JSON.stringify({
        id,
        name: `密钥 ${i}`,
        secret: i % 2 ? "read" : "trade",
        signing: i % 2 ? "auto" : "manual",
        capability: "okx",
        account: String(i >> 1),
        state: "usable",
        label: "x",
        reason: "",
      }),
    ]),
  );
  await put("INSERT INTO locked_keys VALUES (?,?,?,?)", [
    [keyIds[0], "c".repeat(60), "i".repeat(16), "d".repeat(600)],
  ]);
  await h.sync(
    w,
    [
      {
        rev: 5000,
        kind: "engine",
        data: { stop: "running", sealKey: "k".repeat(88), version: "3" },
      },
    ],
    1e6,
  );
  // Three months of eight figures an hour.
  const at = Array.from({ length: 24 * 90 }, (_, i) => ago(i * HOUR).replace(/:.*/, ":00:00.000Z"));
  for (let s = 0; s < 10; s++)
    for (let m = 0; m < (s < 2 ? 8 : 1); m++)
      await w.db
        .prepare(
          "INSERT OR IGNORE INTO metrics SELECT ?1, ?2, value, 0.03 + key * 0.0001 FROM json_each(?3)",
        )
        .bind(`strategy-${s}`, m === 0 ? "funds" : `m${m}`, JSON.stringify(at))
        .run();
  // A week of a figure a second, a minute to a row, as the engine sends it.
  const minutes = Array.from({ length: 7 * 24 * 60 }, (_, i) => ago(i * 60_000).slice(0, 16));
  await w.db
    .prepare(
      `INSERT OR IGNORE INTO pointMinutes SELECT 'strategy-0', 'm1', m.value,
         (SELECT json_group_array(json_array(m.value || ':' || printf('%02d', s.value) || '.000Z',
            s.value)) FROM json_each(?2) s)
       FROM json_each(?1) m`,
    )
    .bind(JSON.stringify(minutes), JSON.stringify(Array.from({ length: 60 }, (_, i) => i)))
    .run();
  // A day of a list of news said once a minute, each value as large as a value may be.
  const day = Array.from({ length: 24 * 60 }, (_, i) => ago(i * 60_000));
  await w.db
    .prepare(
      `INSERT OR IGNORE INTO pointMinutes SELECT 'strategy-0', 'news', substr(d.value, 1, 16),
         json_array(json_array(d.value, printf('%.8000c', 'x'))) FROM json_each(?1) d`,
    )
    .bind(JSON.stringify(day))
    .run();
  for (const [machine, id] of [
    ["order", "1995"],
    ["strategyRun", "strategy-0"],
    ["packageVersion", "strategy-1@99"],
  ])
    await put(
      "INSERT INTO transitions VALUES (?,?,?,?,?,?,?)",
      Array.from({ length: 250 }, (_, i) => [
        machine,
        id,
        i + 1,
        "TICK",
        "running",
        "running",
        ago(HOUR),
      ]),
    );
  // Thirty days of a strategy that runs every five minutes, and one run as large as one may be: 40
  // steps, 100 reads of 20 to a step, each asked 300 characters, their answers 20,000 in all, and
  // 34 lines of log of 500.
  const read = { asked: "x".repeat(300), answer: "y".repeat(200), ms: 90, ok: true, cut: 400 };
  const largest = [
    { kind: "why", text: "时间表到点" },
    ...Array.from({ length: 5 }, () => ({
      kind: "read",
      tool: "okx.readMarket",
      reads: Array.from({ length: 20 }, () => read),
      left: 0,
    })),
    ...Array.from({ length: 34 }, () => ({ kind: "log", text: "z".repeat(500) })),
  ];
  await put(
    "INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?)",
    Array.from({ length: 8640 }, (_, i) => [
      100_000 + i,
      "strategy-0",
      "strategy-0@99",
      "看浮亏",
      ago((8640 - i) * 5 * 60_000),
      1240,
      "done",
      "浮亏 0.3%，没有超过 2%",
      JSON.stringify(i === 8639 ? largest : [{ kind: "why", text: "时间表到点" }]),
      0,
    ]),
  );
  // The longest a line can be is 4000 characters: a trace.
  await put(
    "INSERT INTO logs VALUES (?,?,?,?,?,?)",
    Array.from({ length: 400 }, (_, i) => [
      i + 1,
      i < 200 ? "strategy-0" : "strategy-1",
      "strategy-0@99",
      ago(HOUR),
      "error",
      i < 200 ? "看过行情，没有机会，继续等。" : 'TypeError "x" 出错了\n'.repeat(200),
    ]),
  );
  await put(
    "INSERT INTO requests (id, kind, target, request, state, deadline, createdAt) VALUES (?,'setParams','strategy-0',?,'applied',?,?)",
    Array.from({ length: 60 }, () => [
      crypto.randomUUID(),
      JSON.stringify({ params: { size: 2, iv: 50 } }),
      ago(HOUR),
      ago(HOUR),
    ]),
  );
  // What an engine keeps after a year: a thousand orders, ten strategies as large as they say they
  // are, a key each, and every version it took in.
  const T = "INSERT INTO engineThings VALUES (?,?,?,?,0,0)";
  await put(T, [
    ...Array.from({ length: 1000 }, (_, i) => [
      "order",
      String(1000 + i),
      i > 989 ? "waiting" : "filled",
      JSON.stringify({
        id: String(1000 + i),
        keys: { trade: keyIds[0] },
        lines: ["x".repeat(400)],
      }),
    ]),
    ...Array.from({ length: 10 }, (_, s) => [
      "strategyRun",
      `strategy-${s}`,
      "running",
      JSON.stringify({ memory: { k: "m".repeat(s === 1 ? 60_000 : 2000) }, todo: [] }),
    ]),
    ...keyIds.map((id) => [
      "exchangeKey",
      id,
      "usable",
      JSON.stringify({ sealed: "s".repeat(900) }),
    ]),
  ]);
  await w.db
    .prepare(
      "INSERT INTO engineThings SELECT 'packageVersion', id, state, '{\"result\":null}', 0, 0 FROM versions",
    )
    .run();
  return { owner, agent, key: keyIds[0]! };
}

/** The number of the engine that started last, which its calls come with. */
async function generationOf(w: h.Worker): Promise<number> {
  const turn = w.db.prepare("SELECT generation FROM engineGeneration WHERE id = 'engine'");
  const generation = await turn.first<number>("generation");
  return generation ?? 0;
}

export function cases(w: h.Worker, o: Awaited<ReturnType<typeof fill>>): Case[] {
  const same = (name: string, url: string, init: Call["init"]): Case => ({
    name,
    calls: async (n) => Array.from({ length: n }, () => ({ url, init })),
  });
  const get = (url: string, of = "") => same(`GET ${url.split("?")[0]}${of}`, url, { as: o.owner });
  const each = (name: string, url: string, make: (i: number) => Promise<Call["init"]>): Case => ({
    name,
    calls: async (n) => {
      const out: Call[] = [];
      for (let i = 0; i < n; i++) out.push({ url, init: await make(i) });
      return out;
    },
  });
  const request = (kind: never, target: (i: number) => string, more: object = {}) =>
    each(`POST /api/requests ${kind as string}`, "/api/requests", async (i) => {
      const r = h.request(kind, target(i), more, 100);
      const signs = !["stop", "rename", "removeAgent"].includes(kind);
      const seals = ["signOrder", "addKey"].includes(kind);
      return {
        ...h.post({
          request: r,
          assertion: signs ? await o.owner.key.sign(r) : null,
          sealed: seals ? { key: "k".repeat(88), iv: "i".repeat(16), data: "d".repeat(800) } : null,
          locked: null,
        }),
        as: o.owner,
      };
    });
  const mcp = (name: string, args: (i: number) => object, of = "") =>
    each(`MCP ${name}${of}`, "/mcp", async (i) => ({
      ...h.post({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args(i) },
      }),
      as: o.agent,
      headers: {
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
    }));
  const uploads = (n: number, bytes: number) =>
    Array.from({ length: n }, (_, i) =>
      i % 3
        ? {
            rev: ++rev,
            kind: "metric",
            data: { strategy: "strategy-0", name: `m${i % 8}`, at: ago(0), value: i },
          }
        : {
            rev: ++rev,
            kind: "log",
            data: {
              strategy: "strategy-0",
              version: "strategy-0@99",
              at: ago(0),
              level: "info",
              text: "看".repeat(Math.max(1, Math.floor(bytes / (n / 3)) - 200)),
            },
          },
    );
  /** A call as the engine makes it: with its session, and with its number where it says something. */
  const asEngine = async (body?: object): Promise<Call["init"]> => {
    const as = await w.engine();
    if (body === undefined) return { as };
    const generation = await generationOf(w);
    return { ...h.post({ ...body, generation }), as };
  };
  const engine = (name: string, after: number, n: number, bytes = 0) =>
    each(`POST /engine/sync ${name}`, "/engine/sync", () =>
      asEngine({ after, uploads: uploads(n, bytes) }),
    );
  /** What the engine keeps of so many things, each this large, as it says them. */
  const kept = (name: string, n: number, bytes: number) =>
    each(`POST /engine/sync ${name}`, "/engine/sync", async () => {
      const things = Array.from({ length: n }, (_, i) => ({
        rev: ++rev + 2 ** 40,
        kind: "thing",
        data: {
          id: `strategyRun/strategy-${i % 10}`,
          state: "running",
          data: { m: "k".repeat(bytes), rev },
        },
      }));
      return asEngine({ after: 1e6, uploads: things });
    });
  const news = (name: string, n: number) =>
    each(`POST /engine/sync ${name}`, "/engine/sync", async () => {
      // What an earlier call left waiting would take the place of these.
      await w.db.prepare("DELETE FROM notices WHERE state != 'sent'").run();
      await w.db.prepare("DELETE FROM pushes WHERE state != 'sent'").run();
      const uploads = Array.from({ length: n }, () => ({
        rev: ++rev,
        kind: "notice",
        data: {
          id: `new${rev}`,
          topic: "alert",
          asks: false,
          message: said("x"),
          about: "x",
          at: ago(0),
        },
      }));
      return asEngine({ after: 1e6, uploads });
    });
  const key = o.owner.key;
  /** Asks what a passkey is to answer; what the browser keeps of it goes with the answer. */
  const question = async (path: string, body: object) => {
    const asked = await w.call(path, h.post(body));
    const { challenge } = (await asked.json()) as { challenge: string };
    return { challenge, headers: { cookie: h.cookieOf(asked) } };
  };
  const guest = async (i: number) => {
    const token = `invited-${rev++}-${i}-${"x".repeat(30)}`;
    const id = crypto.randomUUID();
    await w.db
      .prepare(
        "INSERT INTO user (id, role, name, email, state, inviteHash, deadline, createdAt, updatedAt) VALUES (?1, 'viewer', ?1, ?1 || '@sunshine.invalid', 'invited', ?2, ?3, 0, 0)",
      )
      .bind(id, await secretHash(token), ago(-HOUR))
      .run();
    return token;
  };
  return [
    same("GET /api/me", "/api/me", { as: o.owner }),
    same("GET /api/board, not signed in", "/api/board", {}),
    same("POST /api/session/challenge", "/api/session/challenge", h.post({})),
    each("POST /api/session", "/api/session", async () => {
      const { challenge, headers } = await question("/api/session/challenge", {});
      return { ...h.post(await key.assert(challenge)), headers };
    }),
    same("POST /api/session/end", "/api/session/end", {
      ...h.post({}),
      as: { ...o.owner, cookie: "__Secure-sunshine.session_token=none" },
    }),
    same("POST /api/setup/options, done before", "/api/setup/options", h.post({ code: "x" })),
    each("POST /api/invite/options", "/api/invite/options", async (i) =>
      h.post({ token: await guest(i) }),
    ),
    each("POST /api/invite", "/api/invite", async (i) => {
      const token = await guest(i);
      const k = await SoftPasskey.create("sunshine.test", h.ORIGIN);
      const { challenge, headers } = await question("/api/invite/options", { token });
      return { ...h.post({ token, response: await k.register(challenge) }), headers };
    }),
    same("POST /engine/session", "/engine/session", { method: "POST", as: h.ENGINE }),
    get("/api/board"),
    get("/api/funds?offset=480"),
    get("/api/orders"),
    get("/api/orders/1995"),
    get("/api/strategies/strategy-0"),
    get("/api/strategies/strategy-1", ", 384 KB"),
    get("/api/strategies/strategy-0/metrics?days=30"),
    get("/api/strategies/strategy-0/metrics?days=90", ", 90 days"),
    get("/api/strategies/strategy-0/points?field=m1&days=7"),
    get("/api/strategies/strategy-0/points?field=news&days=1", ", values of 8 KB"),
    get("/api/versions"),
    get("/api/versions/strategy-0@100"),
    get("/api/versions/strategy-1@100", ", 2 × 384 KB"),
    get("/api/versions/strategy-1@99/page", ", 256 KB"),
    get("/api/notices"),
    get("/api/strategies/strategy-0/runs"),
    get("/api/strategies/strategy-0/runs?before=104000", ", an older page"),
    get("/api/runs/108639", ", the largest"),
    get("/api/logs/strategy-0"),
    get("/api/logs/strategy-1", ", 200 traces"),
    get("/api/keys"),
    get(`/api/keys/${o.key}/locked`),
    get("/api/people"),
    request("signOrder" as never, () => "1995", { hash: "f".repeat(64), signedAt: ago(0) }),
    request("addAgent" as never, (i) => `agent-${rev++}-${i}`),
    request("stop" as never, () => "engine"),
    get("/api/requests/none"),
    get("/api/phones"),
    each("POST /api/phones", "/api/phones", async () => ({
      ...h.post(await phone()),
      as: o.owner,
    })),
    same("POST /api/phones/off", "/api/phones/off", { ...h.post({ phone: "x" }), as: o.owner }),
    each("GET /engine/link", "/engine/link", async () => ({ as: await w.engine() })),
    engine("empty", 1e6, 0),
    news("news", 1),
    news("news, said three times", 3),
    engine("10 reports", 1e6, 10),
    engine("300 reports, 700 KB", 1e6, 300, 230_000),
    engine("5 packages of 10 KB", 1, 0),
    engine("5 packages, 3 of 384 KB", 199, 0),
    kept("10 things", 10, 2000),
    kept("30 things of 20 KB", 30, 20_000),
    each("POST /engine/begin", "/engine/begin", async () => {
      const init = await asEngine();
      return { ...init, method: "POST" };
    }),
    each("GET /engine/things", "/engine/things", () => asEngine()),
    each("GET /engine/things, strategies", "/engine/things?after=strategyRun%2F", () => asEngine()),
    each("GET /engine/packages", "/engine/packages?after=0", () => asEngine()),
    each("GET /engine/packages, 384 KB", "/engine/packages?after=197", () => asEngine()),
    each(
      "GET /engine/points",
      `/engine/points?strategy=strategy-0&name=m1&since=${encodeURIComponent(ago(30 * 24 * HOUR))}&most=500`,
      () => asEngine(),
    ),
    each(
      "GET /engine/points, values of 8 KB",
      `/engine/points?strategy=strategy-0&name=news&since=${encodeURIComponent(ago(30 * 24 * HOUR))}&most=500`,
      () => asEngine(),
    ),
    each("MCP tools/list", "/mcp", async () => ({
      ...h.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      as: o.agent,
      headers: {
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
    })),
    mcp("guide", () => ({})),
    mcp("list_strategies", () => ({})),
    mcp("read_strategy", () => ({ strategy: "strategy-0", days: 90 })),
    mcp("read_version", () => ({ version: "strategy-0@100" })),
    mcp("read_version", () => ({ version: "strategy-1@100" }), ", 2 × 384 KB"),
    mcp("read_version", () => ({ version: "strategy-1@100", page: true }), ", 256 KB page"),
    mcp("read_orders", () => ({})),
    mcp("read_logs", () => ({ strategy: "strategy-0" })),
    mcp("read_logs", () => ({ strategy: "strategy-1" }), ", 200 traces"),
    mcp("check_package", (i) => ({ files: sized("new-one", "新的", 0, `c${i}`) })),
    mcp(
      "check_package",
      (i) => ({ files: sized("new-one", "新的", MAX_PACKAGE_BYTES - 2000, `c${i}`) }),
      ", 384 KB",
    ),
    mcp("submit_package", (i) => ({
      files: sized("new-one", "新的", 0, `s${rev++}${i}`),
      note: "多等一会儿再买",
    })),
    mcp(
      "submit_package",
      (i) => ({
        files: sized("new-big", "大的", MAX_PACKAGE_BYTES - 2000, `s${rev++}${i}`),
        note: "多等一会儿再买",
      }),
      ", 384 KB",
    ),
  ];
}
