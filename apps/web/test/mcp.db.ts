// An outside agent at the MCP endpoint, over HTTP with the official client, against the real
// web schema. The engine's control API is the outside world here and is faked.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vite-plus/test";
import {
  createIdentity,
  listIdentities,
  renewToken,
  revokeIdentity,
  verifyToken,
} from "@/lib/server/agents";
import { auth, db } from "@/lib/server/auth";
import { agentEngine } from "@/lib/server/engine-http";
import { record } from "@/lib/server/mcp/audit";
import { createMcpEndpoint } from "@/lib/server/mcp/handler";
import { createLimits } from "@/lib/server/mcp/limits";
import { FakeEngine, freshWebDb, listen } from "./helpers/console.ts";

const HUMAN = "human-1";
const CONTROL_TOKEN = "control-token-of-the-test-console-0123456789";
const HASH = "ab".repeat(32);
const EXPECTED_TOOLS = [
  "get_code_bundle",
  "get_manifest",
  "get_order_request",
  "get_settings",
  "get_strategy",
  "list_order_requests",
  "list_strategies",
  "request_enable",
  "submit_code_bundle",
  "submit_manifest",
  "submit_order_request",
];

const engine = new FakeEngine(CONTROL_TOKEN);
let store: Awaited<ReturnType<typeof freshWebDb>>;
let sql: pg.Client;
let served: { url: string; close: () => Promise<void> }[] = [];
let names = 0;

/** The endpoint with its own counters, so one test's calls do not use up another's limit. */
async function endpoint(
  limits = { requestsPerMinute: 1000, ordersPerMinute: 1000 },
): Promise<string> {
  const handler = createMcpEndpoint({
    verify: verifyToken,
    engine: agentEngine,
    audit: record,
    limits: createLimits(limits),
    host: "console.test",
  });
  const s = await listen(handler);
  served.push(s);
  return `${s.url}/api/mcp`;
}

async function identity(scopes: string[] = ["read", "propose", "trade"], days = 30) {
  return createIdentity(HUMAN, { name: `agent-${names++}`, scopes, days });
}

async function connect(
  url: string,
  token: string,
  era: "modern" | "legacy" = "modern",
): Promise<Client> {
  // The client speaks the 2025 handshake unless told to negotiate; "modern" is 2026-07-28.
  const client = new Client(
    { name: "test-agent", version: "1" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : undefined,
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

/** A tool call as raw HTTP, for what the client library hides: status and headers. */
function post(
  url: string,
  token: string,
  tool: string,
  args: unknown,
  headers: Record<string, string> = {},
) {
  return fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
}

const textOf = (result: { content?: unknown }) => (result.content as { text: string }[])[0].text;

async function audit(agent: string) {
  const rows = await sql.query("SELECT * FROM web.mcp_audit WHERE agent = $1 ORDER BY pos", [
    agent,
  ]);
  return rows.rows as {
    method: string;
    tool: string | null;
    summary: object;
    status: string;
    detail: string | null;
  }[];
}

beforeAll(async () => {
  store = await freshWebDb();
  await engine.start();
  process.env.WEB_DATABASE_URL = store.url;
  process.env.BETTER_AUTH_URL = "http://console.test";
  process.env.BETTER_AUTH_SECRET = "test-only-secret-test-only-secret-0123456789";
  process.env.ENGINE_URL = engine.url;
  process.env.ENGINE_CONTROL_TOKEN = CONTROL_TOKEN;
  sql = new pg.Client({ connectionString: store.url });
  await sql.connect();
  await sql.query("INSERT INTO web.user (id, name, email) VALUES ($1, 'Human', 'me@example.com')", [
    HUMAN,
  ]);
});

beforeEach(() => {
  engine.received.length = 0;
  engine.routes = {};
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(served.map((s) => s.close()));
  served = [];
});

afterAll(async () => {
  await db().$client.end();
  await sql.end();
  await engine.stop();
  await store.drop();
});

describe("an agent with a token a human issued", () => {
  test("lists what the engine holds for its identity, and for no other", async () => {
    const url = await endpoint();
    const a = await identity();
    const b = await identity();
    engine.routes["GET /v1/agent/strategies"] = (r) => ({
      status: 200,
      body: r.agent === a.id ? [{ id: "Alpha-1", kind: "agent", agent: a.id, enabled: false }] : [],
    });

    const seenByA = await (
      await connect(url, a.token)
    ).callTool({ name: "list_strategies", arguments: {} });
    const seenByB = await (
      await connect(url, b.token)
    ).callTool({ name: "list_strategies", arguments: {} });

    expect(JSON.parse(textOf(seenByA))).toEqual([
      { id: "Alpha-1", kind: "agent", agent: a.id, enabled: false },
    ]);
    expect(JSON.parse(textOf(seenByB))).toEqual([]);
    expect(engine.received.map((r) => r.agent)).toEqual([a.id, b.id]);
    expect(engine.received.every((r) => r.authorization === `Bearer ${CONTROL_TOKEN}`)).toBe(true);
    const methods = (await audit(a.id)).map((r) => r.method);
    expect(methods).toEqual(["server/discover", "tools/call"]);
  });

  test("cannot make the console act as another agent", async () => {
    const url = await endpoint();
    const a = await identity();
    const other = await identity();
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };

    const response = await post(
      url,
      a.token,
      "list_strategies",
      { agent: other.id, "x-agent-id": other.id },
      { "x-agent-id": other.id },
    );

    expect(response.status).toBe(200);
    expect(engine.received.map((r) => r.agent)).toEqual([a.id]);
    expect(engine.received[0].path).toBe("/v1/agent/strategies");
  });

  test("is served on the 2025 revisions of the protocol too", async () => {
    const url = await endpoint();
    const a = await identity();
    engine.routes["GET /v1/agent/strategies/Alpha-1"] = {
      status: 200,
      body: { id: "Alpha-1", readKeys: { md: false } },
    };

    const client = await connect(url, a.token, "legacy");
    const result = await client.callTool({
      name: "get_strategy",
      arguments: { strategy: "Alpha-1" },
    });

    expect(JSON.parse(textOf(result))).toEqual({ id: "Alpha-1", readKeys: { md: false } });
    expect(engine.received.map((r) => r.agent)).toEqual([a.id]);
    expect((await audit(a.id)).map((r) => r.method)).toContain("initialize");
  });

  test("reaches every agent path of the engine, and only agent paths", async () => {
    const url = await endpoint();
    const a = await identity();
    const client = await connect(url, a.token);
    const manifest = { version: 1, type: "strategy_manifest", id: "Alpha-1", mode: "hosted" };
    const request = {
      version: 1,
      type: "order_request",
      strategy: "Alpha-1",
      request_id: "req-00000001",
    };

    await client.callTool({ name: "list_strategies", arguments: {} });
    await client.callTool({ name: "get_strategy", arguments: { strategy: "Alpha-1" } });
    await client.callTool({ name: "get_manifest", arguments: { hash: HASH } });
    await client.callTool({ name: "get_code_bundle", arguments: { hash: HASH } });
    await client.callTool({ name: "get_settings", arguments: { hash: HASH } });
    await client.callTool({ name: "list_order_requests", arguments: { strategy: "Alpha-1" } });
    await client.callTool({
      name: "get_order_request",
      arguments: { strategy: "Alpha-1", request_id: "req-00000001" },
    });
    await client.callTool({ name: "submit_code_bundle", arguments: { bundle: { version: 1 } } });
    await client.callTool({ name: "submit_manifest", arguments: { manifest, settings: { k: 1 } } });
    await client.callTool({
      name: "request_enable",
      arguments: { strategy: "Alpha-1", manifest: HASH },
    });
    await client.callTool({ name: "submit_order_request", arguments: { request } });

    expect(engine.received.map((r) => [r.method, r.path, r.body])).toEqual([
      ["GET", "/v1/agent/strategies", undefined],
      ["GET", "/v1/agent/strategies/Alpha-1", undefined],
      ["GET", `/v1/agent/manifests/${HASH}`, undefined],
      ["GET", `/v1/agent/code-bundles/${HASH}`, undefined],
      ["GET", `/v1/agent/settings/${HASH}`, undefined],
      ["GET", "/v1/agent/order-requests/Alpha-1", undefined],
      ["GET", "/v1/agent/order-requests/Alpha-1/req-00000001", undefined],
      ["POST", "/v1/agent/code-bundles", { bundle: { version: 1 } }],
      ["POST", "/v1/agent/manifests", { manifest, settings: { k: 1 } }],
      ["POST", "/v1/agent/enable-requests", { strategy: "Alpha-1", manifest: HASH }],
      ["POST", "/v1/agent/order-requests", { request }],
    ]);
    expect(engine.received.every((r) => r.agent === a.id)).toBe(true);
  });

  test("cannot name a path of its own in an argument", async () => {
    const url = await endpoint();
    const a = await identity();
    const client = await connect(url, a.token);

    const result = await client.callTool({
      name: "get_strategy",
      arguments: { strategy: "../../strategies" },
    });

    expect(result.isError).toBe(true);
    expect(engine.received).toEqual([]);
  });
});

describe("the tools an agent is offered", () => {
  test("are the reading, proposing and order-request tools, and nothing that approves", async () => {
    const url = await endpoint();
    const a = await identity();

    const { tools } = await (await connect(url, a.token)).listTools();

    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
    const acting = /approv|enabl|disabl|resum|halt|deploy|key|limit|passkey|registration|revoke/i;
    expect(tools.map((t) => t.name).filter((n) => acting.test(n))).toEqual(["request_enable"]);
    const ask = tools.find((t) => t.name === "request_enable");
    expect(ask?.description).toContain("it enables nothing");
  });

  test("say that a human approves with a passkey and that an order waits for approval and a hold", async () => {
    const url = await endpoint();
    const a = await identity();

    const { tools } = await (await connect(url, a.token)).listTools();
    const described = (name: string) => tools.find((t) => t.name === name)?.description ?? "";

    for (const name of ["submit_code_bundle", "submit_manifest", "request_enable"]) {
      expect(described(name)).toContain("passkey");
    }
    expect(described("submit_order_request")).toContain("passkey approval");
    expect(described("submit_order_request")).toContain("10-second hold");
  });
});

describe("an identity that is no longer good", () => {
  test("is refused from the next request after a human revokes it", async () => {
    const url = await endpoint();
    const a = await identity();
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };
    expect((await post(url, a.token, "list_strategies", {})).status).toBe(200);

    await revokeIdentity(HUMAN, a.id);
    const refused = await post(url, a.token, "list_strategies", {});

    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(engine.received).toHaveLength(1);
    await expect(connect(url, a.token)).rejects.toThrow();
  });

  test("is refused once its token has expired", async () => {
    const url = await endpoint();
    const a = await identity(["read"], 1);
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };
    expect((await post(url, a.token, "list_strategies", {})).status).toBe(200);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    const refused = await post(url, a.token, "list_strategies", {});

    expect(refused.status).toBe(401);
    expect(engine.received).toHaveLength(1);
  });

  test("keeps its identity under a new token, and the old token stops working", async () => {
    const url = await endpoint();
    const a = await identity(["read"]);
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };

    const renewed = await renewToken(HUMAN, a.id);

    expect((await post(url, a.token, "list_strategies", {})).status).toBe(401);
    expect((await post(url, renewed.token, "list_strategies", {})).status).toBe(200);
    expect(engine.received.map((r) => r.agent)).toEqual([a.id]);
  });

  test("can be given a new token after the old one has expired", async () => {
    const url = await endpoint();
    const a = await identity(["read"], 1);
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    expect((await post(url, a.token, "list_strategies", {})).status).toBe(401);

    const renewed = await renewToken(HUMAN, a.id);

    expect((await post(url, renewed.token, "list_strategies", {})).status).toBe(200);
    expect(engine.received.map((r) => r.agent)).toEqual([a.id]);
  });

  test("cannot be renewed after it is revoked", async () => {
    const a = await identity();
    await revokeIdentity(HUMAN, a.id);

    await expect(renewToken(HUMAN, a.id)).rejects.toThrow("revoked");
  });

  test("is refused without a token, with a made-up token, and with the token in the address", async () => {
    const url = await endpoint();
    const a = await identity();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };

    const none = await fetch(url, { method: "POST", headers, body });
    const invented = await post(url, `sun_${"x".repeat(64)}`, "list_strategies", {});
    const inQuery = await fetch(`${url}?access_token=${a.token}`, {
      method: "POST",
      headers,
      body,
    });

    expect([none.status, invented.status, inQuery.status]).toEqual([401, 401, 401]);
    expect(none.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect(engine.received).toEqual([]);
  });
});

describe("scopes", () => {
  const cancel = {
    version: 1,
    type: "order_request",
    strategy: "Remote-1",
    request_id: "req-00000001",
    action: { kind: "cancel", parent: "req-00000000" },
  };
  const request = cancel;

  test("a token without trade cannot submit an order request", async () => {
    const url = await endpoint();
    const a = await identity(["read", "propose"]);

    const refused = await post(url, a.token, "submit_order_request", { request });

    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(refused.headers.get("www-authenticate")).toContain('scope="trade"');
    expect(engine.received).toEqual([]);
    const client = await connect(url, a.token);
    await expect(
      client.callTool({ name: "submit_order_request", arguments: { request } }),
    ).rejects.toThrow();
    const legacy = await connect(url, a.token, "legacy");
    await expect(
      legacy.callTool({ name: "submit_order_request", arguments: { request } }),
    ).rejects.toThrow();
    expect(engine.received).toEqual([]);
  });

  test("a token with trade is answered with the order and reads it by its request id", async () => {
    const url = await endpoint();
    const a = await identity(["read", "trade"]);
    const sell = { instrument: "BTC-USD-261218-92000-P", side: "sell", size: "1", price: "0.0155" };
    const request = { ...cancel, action: { kind: "open", order: sell } };
    const order = { request_id: "req-00000001", status: "submitted", order_id: "ab".repeat(32) };
    engine.routes["POST /v1/agent/order-requests"] = {
      status: 200,
      body: { ...order, events: [{ status: "submitted" }] },
    };
    engine.routes["GET /v1/agent/order-requests/Remote-1/req-00000001"] = {
      status: 200,
      body: {
        ...order,
        status: "accepted",
        events: [
          { status: "submitted", at: "2026-12-09T00:00:00Z" },
          { status: "accepted", at: "2026-12-09T00:01:00Z" },
        ],
      },
    };
    const client = await connect(url, a.token);

    const placed = await client.callTool({ name: "submit_order_request", arguments: { request } });
    const outcome = await client.callTool({
      name: "get_order_request",
      arguments: { strategy: "Remote-1", request_id: "req-00000001" },
    });

    expect(JSON.parse(textOf(placed))).toMatchObject(order);
    expect(JSON.parse(textOf(outcome)).status).toBe("accepted");
    expect(engine.received[0].body).toEqual({ request });
  });

  test("a refused request comes back with the reason and leaves no order to read", async () => {
    const url = await endpoint();
    const a = await identity(["read", "trade"]);
    const refused = {
      request_id: "req-00000001",
      status: "refused",
      detail: "risk gate: price: 0.005 is below the mark",
    };
    engine.routes["POST /v1/agent/order-requests"] = { status: 200, body: refused };
    engine.routes["GET /v1/agent/order-requests/Remote-1/req-00000001"] = {
      status: 404,
      body: { error: "not found: req-00000001" },
    };
    const client = await connect(url, a.token);

    const answer = await client.callTool({ name: "submit_order_request", arguments: { request } });
    const read = await client.callTool({
      name: "get_order_request",
      arguments: { strategy: "Remote-1", request_id: "req-00000001" },
    });

    expect(answer.isError).not.toBe(true);
    expect(JSON.parse(textOf(answer))).toEqual(refused);
    expect(textOf(read)).toBe("Refused (404): not found: req-00000001");
  });

  test("an agent is told to try again when the strategy's host decided nothing", async () => {
    const url = await endpoint();
    const a = await identity(["read", "trade"]);
    const reason =
      "Remote-1's host is not running or did not answer (ConnectionRefusedError); try again: a request_id is never placed twice";
    engine.routes["POST /v1/agent/order-requests"] = { status: 503, body: { error: reason } };
    const client = await connect(url, a.token);

    const answer = await client.callTool({ name: "submit_order_request", arguments: { request } });

    expect(answer.isError).toBe(true);
    expect(textOf(answer)).toBe(`Try again (503): ${reason}`);
    expect((await audit(a.id)).at(-1)).toMatchObject({ status: "engine_503", detail: reason });
  });

  test("a read-only token cannot submit code, a manifest or an enable request", async () => {
    const url = await endpoint();
    const a = await identity(["read"]);

    const statuses = [
      (await post(url, a.token, "submit_code_bundle", { bundle: {} })).status,
      (await post(url, a.token, "submit_manifest", { manifest: {} })).status,
      (await post(url, a.token, "request_enable", { strategy: "Alpha-1", manifest: HASH })).status,
    ];

    expect(statuses).toEqual([403, 403, 403]);
    expect(engine.received).toEqual([]);
  });

  test("a token without read cannot read", async () => {
    const url = await endpoint();
    const a = await identity(["propose"]);

    expect((await post(url, a.token, "list_strategies", {})).status).toBe(403);
    expect(engine.received).toEqual([]);
  });
});

describe("what the engine refuses", () => {
  test("reaches the agent as the engine's own reason", async () => {
    const url = await endpoint();
    const a = await identity();
    engine.routes["GET /v1/agent/strategies/Other-1"] = {
      status: 404,
      body: { error: "not found: Other-1" },
    };
    engine.routes["POST /v1/agent/order-requests"] = {
      status: 403,
      body: { error: "Remote-1 is not live: a human has not approved it" },
    };
    engine.routes["POST /v1/agent/manifests"] = {
      status: 400,
      body: { error: "not a manifest: 'id' is a required property" },
    };
    const client = await connect(url, a.token);

    const missing = await client.callTool({
      name: "get_strategy",
      arguments: { strategy: "Other-1" },
    });
    const notLive = await client.callTool({
      name: "submit_order_request",
      arguments: { request: {} },
    });
    const invalid = await client.callTool({ name: "submit_manifest", arguments: { manifest: {} } });

    expect([missing.isError, notLive.isError, invalid.isError]).toEqual([true, true, true]);
    expect(textOf(missing)).toBe("Refused (404): not found: Other-1");
    expect(textOf(notLive)).toBe(
      "Refused (403): Remote-1 is not live: a human has not approved it",
    );
    expect(textOf(invalid)).toBe("Refused (400): not a manifest: 'id' is a required property");
  });

  test("tells the agent nothing when the engine fails or refuses the console itself", async () => {
    const url = await endpoint();
    const a = await identity();
    engine.routes["GET /v1/agent/strategies"] = {
      status: 500,
      body: { error: "internal", trace: "psycopg.OperationalError at 10.0.0.7" },
    };
    engine.routes["GET /v1/agent/manifests/" + HASH] = {
      status: 401,
      body: { error: "unauthorized" },
    };
    const client = await connect(url, a.token);

    const broken = await client.callTool({ name: "list_strategies", arguments: {} });
    const locked = await client.callTool({ name: "get_manifest", arguments: { hash: HASH } });

    for (const result of [broken, locked]) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        "The service could not complete this. Try again later; if it keeps failing, tell the human.",
      );
    }
  });
});

describe("rate limits", () => {
  test("refuse an agent's requests after the limit, with the reason, and recover a minute later", async () => {
    const url = await endpoint({ requestsPerMinute: 3, ordersPerMinute: 1000 });
    const a = await identity();
    const b = await identity();
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };
    vi.useFakeTimers({ toFake: ["Date"] });

    const first = [];
    for (let i = 0; i < 3; i++)
      first.push((await post(url, a.token, "list_strategies", {})).status);
    const over = await post(url, a.token, "list_strategies", {});
    const other = await post(url, b.token, "list_strategies", {});
    vi.setSystemTime(Date.now() + 61_000);
    const later = await post(url, a.token, "list_strategies", {});

    expect(first).toEqual([200, 200, 200]);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await over.json()).error.message).toMatch(
      /^rate limit: at most 3 requests per minute for one agent; try again in \d+ s$/,
    );
    expect(other.status).toBe(200);
    expect(later.status).toBe(200);
    expect(engine.received.filter((r) => r.agent === a.id)).toHaveLength(4);
  });

  test("hold order requests to a tighter limit of their own", async () => {
    const url = await endpoint({ requestsPerMinute: 1000, ordersPerMinute: 2 });
    const a = await identity();
    engine.routes["POST /v1/agent/order-requests"] = { status: 200, body: { status: "refused" } };
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };
    const client = await connect(url, a.token);
    vi.useFakeTimers({ toFake: ["Date"] });

    const results = [];
    for (let i = 0; i < 3; i++) {
      results.push(
        await client.callTool({ name: "submit_order_request", arguments: { request: { n: i } } }),
      );
    }
    const reading = await client.callTool({ name: "list_strategies", arguments: {} });
    vi.setSystemTime(Date.now() + 61_000);
    const later = await client.callTool({
      name: "submit_order_request",
      arguments: { request: { n: 3 } },
    });

    expect(results.map((r) => r.isError === true)).toEqual([false, false, true]);
    expect(textOf(results[2])).toMatch(
      /^rate limit: at most 2 order requests per minute for one agent/,
    );
    expect(reading.isError).not.toBe(true);
    expect(later.isError).not.toBe(true);
    expect(engine.received.filter((r) => r.method === "POST").map((r) => r.body)).toEqual([
      { request: { n: 0 } },
      { request: { n: 1 } },
      { request: { n: 3 } },
    ]);
  });
});

describe("the audit log", () => {
  test("has a row for every call, with hashes and sizes in place of code", async () => {
    const url = await endpoint();
    const tight = await endpoint({ requestsPerMinute: 1, ordersPerMinute: 1000 });
    const a = await identity(["read", "propose"]);
    const bundle = {
      version: 1,
      type: "code_bundle",
      files: {
        "strategy.py": "SECRET_SAUCE = 'never in the log'\n".repeat(40),
        "util.py": "x = 1\n",
      },
    };
    const manifest = {
      version: 1,
      type: "strategy_manifest",
      id: "Alpha-1",
      mode: "hosted",
      description: "FREE TEXT",
    };
    engine.routes["POST /v1/agent/code-bundles"] = { status: 200, body: { hash: HASH } };
    engine.routes["POST /v1/agent/manifests"] = {
      status: 400,
      body: { error: "code: submit the code bundle first" },
    };
    engine.routes["GET /v1/agent/strategies/Other-1"] = {
      status: 404,
      body: { error: "not found: Other-1" },
    };
    const client = await connect(url, a.token);

    await client.listTools();
    await client.callTool({ name: "submit_code_bundle", arguments: { bundle } });
    await client.callTool({
      name: "submit_manifest",
      arguments: { manifest, settings: { secret_setting: "HIDDEN" } },
    });
    await client.callTool({ name: "get_strategy", arguments: { strategy: "Other-1" } });
    await post(url, a.token, "submit_order_request", { request: { note: "HIDDEN" } });
    await post(url, a.token, "approve_manifest", { manifest: HASH });
    for (let i = 0; i < 4; i++) await post(tight, a.token, "list_strategies", {});

    const rows = await audit(a.id);
    const calls = rows.filter((r) => r.method !== "server/discover");
    expect(calls.map((r) => [r.method, r.tool, r.status])).toEqual([
      ["tools/list", null, "ok"],
      ["tools/call", "submit_code_bundle", "ok"],
      ["tools/call", "submit_manifest", "engine_400"],
      ["tools/call", "get_strategy", "engine_404"],
      ["tools/call", "submit_order_request", "insufficient_scope"],
      ["tools/call", "approve_manifest", "rejected"],
      ["tools/call", "list_strategies", "engine_404"],
      // The minute's first refusal is kept; the two after it are not, so a flood cannot fill the log.
      ["-", null, "rate_limited"],
    ]);
    const stored = calls[1].summary as {
      bundle: { sha256: string; bytes: number; files: number; type: string };
    };
    expect(stored.bundle.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.bundle.bytes).toBeGreaterThan(1000);
    expect(stored.bundle.files).toBe(2);
    expect(stored.bundle.type).toBe("code_bundle");
    expect(calls[1].detail).toBe(`hash ${HASH}`);
    expect(calls[2].summary).toMatchObject({ manifest: { id: "Alpha-1", mode: "hosted" } });
    expect(calls[2].detail).toBe("code: submit the code bundle first");
    expect(calls[3].summary).toEqual({ strategy: "Other-1" });
    const everything = JSON.stringify(rows);
    for (const leaked of ["SECRET_SAUCE", "never in the log", "FREE TEXT", "HIDDEN", a.token]) {
      expect(everything).not.toContain(leaked);
    }
    expect(everything.length).toBeLessThan(6000);
  });

  test("cannot be changed or emptied", async () => {
    const url = await endpoint();
    const a = await identity();
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };
    await post(url, a.token, "list_strategies", {});

    await expect(sql.query("UPDATE web.mcp_audit SET status = 'ok'")).rejects.toThrow(
      "append-only",
    );
    await expect(sql.query("DELETE FROM web.mcp_audit")).rejects.toThrow("append-only");
    await expect(sql.query("TRUNCATE web.mcp_audit")).rejects.toThrow("append-only");
    expect(await audit(a.id)).toHaveLength(1);
  });
});

describe("the console around the endpoint", () => {
  test("refuses a browser page of another origin", async () => {
    const url = await endpoint();
    const a = await identity();
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };

    const foreign = await post(
      url,
      a.token,
      "list_strategies",
      {},
      { origin: "https://evil.example" },
    );
    const own = await post(url, a.token, "list_strategies", {}, { origin: "http://console.test" });

    expect(foreign.status).toBe(403);
    expect(own.status).toBe(200);
  });

  test("answers one message per request and has no stream to open", async () => {
    const url = await endpoint();
    const a = await identity();
    const headers = { authorization: `Bearer ${a.token}`, "content-type": "application/json" };

    const batch = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
    });
    const stream = await fetch(url, { headers: { ...headers, accept: "text/event-stream" } });

    expect(batch.status).toBe(400);
    expect(stream.status).toBe(405);
  });

  test("shows the human each identity with its scopes, expiry, last use and whether it is revoked", async () => {
    const url = await endpoint();
    const used = await identity(["read", "trade"], 7);
    const idle = await identity(["propose"]);
    engine.routes["GET /v1/agent/strategies"] = { status: 200, body: [] };
    const before = Date.now();
    await post(url, used.token, "list_strategies", {});
    await revokeIdentity(HUMAN, idle.id);

    const listed = await listIdentities();
    const one = listed.find((i) => i.id === used.id);
    const other = listed.find((i) => i.id === idle.id);

    expect(one?.scopes).toEqual(["read", "trade"]);
    expect(one?.revokedAt).toBeNull();
    expect(Date.parse(one?.expiresAt ?? "") - before).toBeGreaterThan(6.9 * 24 * 60 * 60 * 1000);
    expect(Date.parse(one?.lastUsedAt ?? "")).toBeGreaterThanOrEqual(before - 1000);
    expect(other?.lastUsedAt).toBeNull();
    expect(other?.revokedAt).not.toBeNull();
    expect(JSON.stringify(listed)).not.toContain(used.token);
  });

  test("stores a token only as a hash, and a token is not a console session", async () => {
    const a = await identity();

    const stored = await sql.query("SELECT * FROM web.apikey");
    const session = await auth().api.getSession({
      headers: new Headers({ "x-api-key": a.token, authorization: `Bearer ${a.token}` }),
    });

    expect(JSON.stringify(stored.rows)).not.toContain(a.token);
    expect(session).toBeNull();
  });

  test("has no way to make or change a token but the console's own pages", async () => {
    const paths = ["create", "update", "delete", "list", "get", "verify"];

    const statuses = await Promise.all(
      paths.map(async (p) => {
        const request = new Request(`http://console.test/api/auth/api-key/${p}`, {
          method: p === "list" || p === "get" ? "GET" : "POST",
          headers: { "content-type": "application/json", origin: "http://console.test" },
          body:
            p === "list" || p === "get"
              ? undefined
              : JSON.stringify({ name: "x", keyId: "x", key: "x" }),
        });
        return (await auth().handler(request)).status;
      }),
    );

    expect(statuses).toEqual([404, 404, 404, 404, 404, 404]);
  });

  test("refuses an identity without a scope, with an unknown scope, a taken name or no expiry", async () => {
    const a = await identity();
    const taken = (await sql.query("SELECT name FROM web.agent WHERE id = $1", [a.id])).rows[0]
      .name;

    await expect(createIdentity(HUMAN, { name: "n1", scopes: [], days: 30 })).rejects.toThrow(
      "scopes",
    );
    await expect(
      createIdentity(HUMAN, { name: "n2", scopes: ["read", "approve"], days: 30 }),
    ).rejects.toThrow("scopes");
    await expect(
      createIdentity(HUMAN, { name: taken, scopes: ["read"], days: 30 }),
    ).rejects.toThrow("name");
    await expect(createIdentity(HUMAN, { name: "n3", scopes: ["read"], days: 0 })).rejects.toThrow(
      "expiry",
    );
    await expect(
      createIdentity(HUMAN, { name: "n4", scopes: ["read"], days: 366 }),
    ).rejects.toThrow("expiry");
  });
});
