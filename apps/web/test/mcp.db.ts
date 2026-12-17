// An outside agent at the MCP endpoint, over HTTP with the official client, against a real main
// database and item store reached through the console's own roles. A remote strategy's host is
// the outside world here: it is played by writing what it would write to the item store.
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
import { manifestHash, type Manifest } from "@sunshine/signer/contracts";
import { auth } from "@/lib/server/auth";
import { closeDatabases, itemStore, mainPool } from "@/lib/server/db";
import { record } from "@/lib/server/mcp/audit";
import { createMcpEndpoint } from "@/lib/server/mcp/handler";
import { createLimits } from "@/lib/server/mcp/limits";
import { ConsoleService } from "@/lib/server/service";
import { PgConsoleTables } from "@/lib/server/tables";
import { BUNDLE, hashOf, remote, source } from "./helpers/agent-reads.ts";
import {
  agentStrategy,
  asAdmin,
  freshDatabases,
  listen,
  useDatabases,
  type Databases,
} from "./helpers/console.ts";
import { Host } from "./helpers/host.ts";

const HUMAN = "human-1";
const HASH = "ab".repeat(32);
const EXPECTED_TOOLS = [
  "get_code_bundle",
  "get_manifest",
  "get_order_request",
  "get_report",
  "get_strategy",
  "list_order_requests",
  "list_strategies",
  "request_enable",
  "submit_card",
  "submit_code_bundle",
  "submit_manifest",
  "submit_order_request",
];

interface Call {
  method: string;
  agent: unknown;
  args: unknown[];
}

/** Every call the endpoint made on the console's service, with the identity it acted as. */
const calls: Call[] = [];
let store: Databases;
let sql: pg.Client;
let host: Host;
/** What the strategy's host does while the console waits for its answer. */
let hostRound: () => Promise<void> = async () => {};

function recorded(service: ConsoleService): ConsoleService {
  return new Proxy(service, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push({ method: String(name), agent: args[0], args: args.slice(1) });
        return value.apply(target, args);
      };
    },
  });
}

const service = () =>
  recorded(
    new ConsoleService(new PgConsoleTables(mainPool(), itemStore()), undefined, () => hostRound()),
  );

/** A remote strategy of `agent` that a human approved and enabled. */
async function liveRemote(id: string, agent: string): Promise<void> {
  const body = remote({ id });
  await agentStrategy(store.mainAdmin, {
    id,
    agent,
    manifest: { hash: manifestHash(body as Manifest), body },
  });
}
let served: { url: string; close: () => Promise<void> }[] = [];
let names = 0;

/** The endpoint with its own counters, so one test's calls do not use up another's limit. */
async function endpoint(
  limits = { requestsPerMinute: 1000, ordersPerMinute: 1000 },
): Promise<string> {
  return serveWith(service(), limits);
}

async function serveWith(
  console: ConsoleService,
  limits = { requestsPerMinute: 1000, ordersPerMinute: 1000 },
): Promise<string> {
  const handler = createMcpEndpoint({
    verify: verifyToken,
    service: console,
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
  store = await freshDatabases();
  useDatabases(store);
  host = new Host(store.itemsAdmin);
  process.env.BETTER_AUTH_URL = "http://console.test";
  process.env.BETTER_AUTH_SECRET = "test-only-secret-test-only-secret-0123456789";
  sql = new pg.Client({ connectionString: store.mainAdmin });
  await sql.connect();
  await sql.query("INSERT INTO web.user (id, name, email) VALUES ($1, 'Human', 'me@example.com')", [
    HUMAN,
  ]);
});

beforeEach(() => {
  calls.length = 0;
  hostRound = async () => {};
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(served.map((s) => s.close()));
  served = [];
});

afterAll(async () => {
  await closeDatabases();
  await sql.end();
  await store.drop();
});

describe("an agent with a token a human issued", () => {
  test("lists the strategies of its own identity, and no other's", async () => {
    const url = await endpoint();
    const a = await identity();
    const b = await identity();
    await agentStrategy(store.mainAdmin, { id: "Alpha-1", agent: a.id });

    const seenByA = await (
      await connect(url, a.token)
    ).callTool({ name: "list_strategies", arguments: {} });
    const seenByB = await (
      await connect(url, b.token)
    ).callTool({ name: "list_strategies", arguments: {} });

    expect(JSON.parse(textOf(seenByA))).toEqual([
      {
        id: "Alpha-1",
        // With no version stored yet, it is called by its id.
        name: "Alpha-1",
        kind: "agent",
        agent: a.id,
        approvedManifest: null,
        itemPublicKey: null,
        enabled: false,
        env: "demo",
        running: false,
        state: { state: "draft" },
        asked: false,
        subaccountUid: null,
        keys: null,
      },
    ]);
    expect(JSON.parse(textOf(seenByB))).toEqual([]);
    expect(calls.map((c) => c.agent)).toEqual([a.id, b.id]);
    const methods = (await audit(a.id)).map((r) => r.method);
    expect(methods).toEqual(["server/discover", "tools/call"]);
  });

  test("cannot make the console act as another agent", async () => {
    const url = await endpoint();
    const a = await identity();
    const other = await identity();

    const response = await post(
      url,
      a.token,
      "list_strategies",
      { agent: other.id, "x-agent-id": other.id },
      { "x-agent-id": other.id },
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([{ method: "agentStrategies", agent: a.id, args: [] }]);
  });

  test("reads another agent's strategy as missing", async () => {
    const url = await endpoint();
    const a = await identity();
    const b = await identity();
    await agentStrategy(store.mainAdmin, { id: "Beta-1", agent: b.id });
    const client = await connect(url, a.token);

    const read = await client.callTool({ name: "get_strategy", arguments: { strategy: "Beta-1" } });
    const orders = await client.callTool({
      name: "list_order_requests",
      arguments: { strategy: "Beta-1" },
    });

    expect(textOf(read)).toBe("Refused (404): not found: Beta-1");
    expect(textOf(orders)).toBe("Refused (404): not found: Beta-1");
  });

  test("is served on the 2025 revisions of the protocol too", async () => {
    const url = await endpoint();
    const a = await identity();
    await agentStrategy(store.mainAdmin, { id: "Gamma-1", agent: a.id });

    const client = await connect(url, a.token, "legacy");
    const result = await client.callTool({
      name: "get_strategy",
      arguments: { strategy: "Gamma-1" },
    });

    expect(JSON.parse(textOf(result))).toMatchObject({ id: "Gamma-1", agent: a.id });
    expect(calls.map((c) => c.agent)).toEqual([a.id]);
    expect((await audit(a.id)).map((r) => r.method)).toContain("initialize");
  });

  test("reaches every agent call of the service, each as its own identity", async () => {
    const url = await endpoint();
    const a = await identity();
    const client = await connect(url, a.token);
    const manifest = { version: 2, type: "strategy_manifest", id: "Alpha-1" };
    const request = {
      version: 2,
      type: "order_request",
      strategy: "Alpha-1",
      request_id: "req-00000001",
    };

    await client.callTool({ name: "list_strategies", arguments: {} });
    await client.callTool({ name: "get_strategy", arguments: { strategy: "Alpha-1" } });
    await client.callTool({ name: "get_manifest", arguments: { hash: HASH } });
    await client.callTool({ name: "get_code_bundle", arguments: { hash: HASH } });
    await client.callTool({ name: "list_order_requests", arguments: { strategy: "Alpha-1" } });
    await client.callTool({
      name: "get_order_request",
      arguments: { strategy: "Alpha-1", request_id: "req-00000001" },
    });
    await client.callTool({ name: "submit_code_bundle", arguments: { bundle: { version: 1 } } });
    await client.callTool({ name: "submit_manifest", arguments: { manifest } });
    await client.callTool({
      name: "request_enable",
      arguments: { strategy: "Alpha-1", manifest: HASH },
    });
    await client.callTool({ name: "submit_order_request", arguments: { request } });

    expect(calls.map((c) => [c.method, c.args])).toEqual([
      ["agentStrategies", []],
      ["agentStrategy", ["Alpha-1"]],
      ["agentManifest", [HASH]],
      ["agentContent", ["code_bundle", HASH]],
      ["agentOrders", ["Alpha-1"]],
      ["agentOrder", ["Alpha-1", "req-00000001"]],
      ["submitBundle", [{ bundle: { version: 1 } }]],
      ["submitManifest", [{ manifest }]],
      ["requestEnable", [{ strategy: "Alpha-1", manifest: HASH }]],
      ["submitOrderRequest", [{ request }]],
    ]);
    expect(calls.every((c) => c.agent === a.id)).toBe(true);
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
    expect(calls).toEqual([]);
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

  test("name every field a manifest needs, the code of a hosted strategy included", async () => {
    const url = await endpoint();
    const a = await identity();

    const { tools } = await (await connect(url, a.token)).listTools();
    const input = tools.find((t) => t.name === "submit_manifest")?.inputSchema;

    const described = String(
      (input?.properties?.manifest as { description?: string } | undefined)?.description,
    );
    for (const field of ["id", "title", "description", "code", "entry"]) {
      expect(described).toContain(`"${field}"`);
    }
    expect(described).not.toContain("subaccount");
  });
});

describe("an identity that is no longer good", () => {
  test("is refused from the next request after a human revokes it", async () => {
    const url = await endpoint();
    const a = await identity();
    expect((await post(url, a.token, "list_strategies", {})).status).toBe(200);

    await revokeIdentity(HUMAN, a.id);
    const refused = await post(url, a.token, "list_strategies", {});

    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(calls).toHaveLength(1);
    await expect(connect(url, a.token)).rejects.toThrow();
  });

  test("is refused once its token has expired", async () => {
    const url = await endpoint();
    const a = await identity(["read"], 1);
    expect((await post(url, a.token, "list_strategies", {})).status).toBe(200);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    const refused = await post(url, a.token, "list_strategies", {});

    expect(refused.status).toBe(401);
    expect(calls).toHaveLength(1);
  });

  test("keeps its identity under a new token, and the old token stops working", async () => {
    const url = await endpoint();
    const a = await identity(["read"]);

    const renewed = await renewToken(HUMAN, a.id);

    expect((await post(url, a.token, "list_strategies", {})).status).toBe(401);
    expect((await post(url, renewed.token, "list_strategies", {})).status).toBe(200);
    expect(calls.map((c) => c.agent)).toEqual([a.id]);
  });

  test("can be given a new token after the old one has expired", async () => {
    const url = await endpoint();
    const a = await identity(["read"], 1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    expect((await post(url, a.token, "list_strategies", {})).status).toBe(401);

    const renewed = await renewToken(HUMAN, a.id);

    expect((await post(url, renewed.token, "list_strategies", {})).status).toBe(200);
    expect(calls.map((c) => c.agent)).toEqual([a.id]);
  });

  test("cannot be renewed after it is revoked", async () => {
    const a = await identity();
    await revokeIdentity(HUMAN, a.id);

    await expect(renewToken(HUMAN, a.id)).rejects.toThrow("没有这个 Agent，或它已吊销");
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
    expect(calls).toEqual([]);
  });
});

describe("scopes", () => {
  const cancel = {
    version: 2,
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
    expect(calls).toEqual([]);
    const client = await connect(url, a.token);
    await expect(
      client.callTool({ name: "submit_order_request", arguments: { request } }),
    ).rejects.toThrow();
    const legacy = await connect(url, a.token, "legacy");
    await expect(
      legacy.callTool({ name: "submit_order_request", arguments: { request } }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  const order = (strategy: string, requestId: string) => ({
    version: 2,
    type: "order_request",
    strategy,
    request_id: requestId,
    action: {
      kind: "open",
      order: { instrument: "BTC-USD-261218-92000-P", side: "sell", size: "1", price: "0.0155" },
    },
  });

  test("a token with trade is answered with the order its host placed, and reads it by its request id", async () => {
    const url = await endpoint();
    const a = await identity(["read", "trade"]);
    await liveRemote("Remote-1", a.id);
    const request = order("Remote-1", "req-00000001");
    let placed = "";
    hostRound = async () => {
      for (const w of await host.waiting())
        placed = await host.place(w.strategy, w.request_id, w.body.action);
    };
    const client = await connect(url, a.token);

    const answer = await client.callTool({ name: "submit_order_request", arguments: { request } });
    await host.receipt(placed, "accepted");
    const outcome = await client.callTool({
      name: "get_order_request",
      arguments: { strategy: "Remote-1", request_id: "req-00000001" },
    });

    expect(JSON.parse(textOf(answer))).toMatchObject({
      request_id: "req-00000001",
      status: "submitted",
      order_id: placed,
    });
    const read = JSON.parse(textOf(outcome));
    expect(read.status).toBe("accepted");
    expect(read.events.map((e: { status: string }) => e.status)).toEqual(["submitted", "accepted"]);
    expect((await audit(a.id)).at(-2)).toMatchObject({ status: "ok", detail: "status submitted" });
  });

  test("a refused request comes back with the host's reason, and the same request id reads the same refusal", async () => {
    const url = await endpoint();
    const a = await identity(["read", "trade"]);
    await liveRemote("Remote-2", a.id);
    const request = order("Remote-2", "req-00000001");
    const reason = "risk gate: price: 0.005 is below the mark";
    hostRound = async () => {
      for (const w of await host.waiting()) await host.refuse(w.strategy, w.request_id, reason);
    };
    const client = await connect(url, a.token);

    const answer = await client.callTool({ name: "submit_order_request", arguments: { request } });
    hostRound = async () => {
      throw new Error("a decided request is not sent to its host again");
    };
    const again = await client.callTool({ name: "submit_order_request", arguments: { request } });
    const read = await client.callTool({
      name: "get_order_request",
      arguments: { strategy: "Remote-2", request_id: "req-00000001" },
    });

    expect(answer.isError).not.toBe(true);
    const refused = JSON.parse(textOf(answer));
    expect(refused).toMatchObject({
      request_id: "req-00000001",
      status: "refused",
      order_id: null,
    });
    expect(refused.events.at(-1).detail).toBe(reason);
    expect(JSON.parse(textOf(again))).toEqual(refused);
    expect(JSON.parse(textOf(read))).toEqual(refused);
  });

  test("a request its host does not take up in time is answered as waiting, then reads as expired and is never placed", async () => {
    const url = await endpoint();
    const a = await identity(["read", "trade"]);
    await liveRemote("Remote-3", a.id);
    const request = order("Remote-3", "req-00000001");
    const client = await connect(url, a.token);

    const answer = await client.callTool({ name: "submit_order_request", arguments: { request } });
    await host.age("Remote-3", "req-00000001");
    const read = await client.callTool({
      name: "get_order_request",
      arguments: { strategy: "Remote-3", request_id: "req-00000001" },
    });

    expect(JSON.parse(textOf(answer))).toMatchObject({ status: "requested", order_id: null });
    const expired = JSON.parse(textOf(read));
    expect(expired.status).toBe("expired");
    expect(expired.events.at(-1).detail).toBe("not taken up in time; never placed");
    await expect(host.place("Remote-3", "req-00000001", request.action)).rejects.toThrow();
  });

  test("a request id used for another request is refused, and the first request stands", async () => {
    const url = await endpoint();
    const a = await identity(["read", "trade"]);
    await liveRemote("Remote-4", a.id);
    const first = order("Remote-4", "req-00000001");
    const other = { ...first, action: { kind: "cancel", parent: "req-00000000" } };
    const client = await connect(url, a.token);

    await client.callTool({ name: "submit_order_request", arguments: { request: first } });
    const refused = await client.callTool({
      name: "submit_order_request",
      arguments: { request: other },
    });

    expect(textOf(refused)).toBe(
      "Refused (400): request_id req-00000001 was used for another request",
    );
    expect((await host.waiting()).filter((w) => w.strategy === "Remote-4")).toEqual([
      { strategy: "Remote-4", request_id: "req-00000001", body: first },
    ]);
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
    expect(calls).toEqual([]);
  });

  test("a token without read cannot read", async () => {
    const url = await endpoint();
    const a = await identity(["propose"]);

    expect((await post(url, a.token, "list_strategies", {})).status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe("what the human rejected on the approvals page", () => {
  const human = () =>
    new ConsoleService(new PgConsoleTables(mainPool(), itemStore()), undefined, async () => {});

  test("an order reads as rejected by the human, with the reason, and is listed so", async () => {
    const url = await endpoint();
    const a = await identity(["read", "trade"]);
    await liveRemote("Remote-R1", a.id);
    const request = {
      version: 2,
      type: "order_request",
      strategy: "Remote-R1",
      request_id: "req-00000001",
      action: {
        kind: "open",
        order: { instrument: "BTC-USD-261218-92000-P", side: "sell", size: "1", price: "0.0155" },
      },
    };
    let placed = "";
    hostRound = async () => {
      for (const w of (await host.waiting()).filter((w) => w.strategy === "Remote-R1"))
        placed = await host.place(w.strategy, w.request_id, w.body.action, {
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        });
    };
    const client = await connect(url, a.token);
    await client.callTool({ name: "submit_order_request", arguments: { request } });

    await human().rejectItem(HUMAN, { item: placed, reason: "too far from the mark" });
    const read = JSON.parse(
      textOf(
        await client.callTool({
          name: "get_order_request",
          arguments: { strategy: "Remote-R1", request_id: "req-00000001" },
        }),
      ),
    );
    const listed = JSON.parse(
      textOf(
        await client.callTool({
          name: "list_order_requests",
          arguments: { strategy: "Remote-R1" },
        }),
      ),
    );

    expect(read).toMatchObject({ status: "rejected_by_human", order_id: placed });
    expect(read.events.at(-1)).toMatchObject({
      status: "rejected_by_human",
      detail: "too far from the mark",
    });
    expect(listed[0]).toEqual(read);
  });

  test("a version reads as rejected, with the reason, and cannot be asked for again", async () => {
    const url = await endpoint();
    const a = await identity(["read", "propose"]);
    await liveRemote("Remote-R2", a.id);
    const [approved] = (await asAdmin(
      store.mainAdmin,
      "SELECT hash, body FROM manifests WHERE strategy = 'Remote-R2'",
    )) as { hash: string; body: Manifest }[];
    const next = { ...approved.body, title: "the next one" } as Manifest;
    const hNext = manifestHash(next);
    await asAdmin(
      store.mainAdmin,
      "INSERT INTO manifests (hash, strategy, body, submitted_by) VALUES ($1, 'Remote-R2', $2, $3)",
      [hNext, JSON.stringify(next), a.id],
    );
    const client = await connect(url, a.token);
    await client.callTool({
      name: "request_enable",
      arguments: { strategy: "Remote-R2", manifest: hNext },
    });

    await human().rejectManifest(HUMAN, { manifest: hNext, reason: "no new hosts" });
    const read = JSON.parse(
      textOf(await client.callTool({ name: "get_strategy", arguments: { strategy: "Remote-R2" } })),
    );
    const again = await client.callTool({
      name: "request_enable",
      arguments: { strategy: "Remote-R2", manifest: hNext },
    });

    expect(read.versions.find((v: { hash: string }) => v.hash === hNext).rejected).toMatchObject({
      reason: "no new hosts",
    });
    expect(read.versions.find((v: { hash: string }) => v.hash === approved.hash).rejected).toBe(
      null,
    );
    expect(read.asked).toBe(false);
    expect(again.isError).toBe(true);
    expect(textOf(again)).toBe(
      "Refused (403): a human rejected this version; submit a new one to be reviewed",
    );
  });

  test("an agent has no tool that rejects, approves or undoes a rejection", async () => {
    const url = await endpoint();
    const a = await identity();

    const { tools } = await (await connect(url, a.token)).listTools();
    const reject = await post(url, a.token, "reject", { item: HASH });

    expect(tools.map((t) => t.name).filter((n) => /reject|refus|declin/i.test(n))).toEqual([]);
    expect(await reject.text()).toContain("Tool reject not found");
    expect(calls.map((c) => c.method)).not.toContain("rejectItem");
    expect(
      await asAdmin(store.mainAdmin, "SELECT 1 FROM web.rejection WHERE target = $1", [HASH]),
    ).toEqual([]);
  });
});

describe("a data source and the dashboard, over MCP (2026-12-17)", () => {
  const card = (id: string, source: string) => ({
    version: 1,
    type: "dashboard_card",
    id,
    title: "隐含波动率",
    source,
    view: { kind: "line", metric: "隐含波动率", days: 30 },
  });
  const said = (value: number) => ({
    version: 1,
    summary: "领口报价 3 组",
    metrics: [{ name: "隐含波动率", value, kind: "percent" }],
  });

  test("an agent reads what its own strategy reported and the reports kept of it, and no other's", async () => {
    const url = await endpoint();
    const a = await identity();
    const b = await identity();
    await agentStrategy(store.mainAdmin, { id: "Reads-1", agent: a.id });
    await agentStrategy(store.mainAdmin, { id: "Reads-2", agent: b.id });
    await sql.query(
      "INSERT INTO strategy_reports (strategy, report, made_at) VALUES ('Reads-1', $1, now())",
      [JSON.stringify(said(0.52))],
    );
    await sql.query(
      "INSERT INTO strategy_report_history (strategy, made_at, report) VALUES " +
        "('Reads-1', now() - interval '2 days', $1), ('Reads-1', now() - interval '20 days', $2)",
      [JSON.stringify(said(0.5)), JSON.stringify(said(0.4))],
    );
    const client = await connect(url, a.token);

    const week = JSON.parse(
      textOf(await client.callTool({ name: "get_report", arguments: { strategy: "Reads-1" } })),
    );
    expect(week).toMatchObject({ strategy: "Reads-1", report: said(0.52), days: 7 });
    expect(week.made_at).toEqual(expect.any(String));
    expect(week.history.map((h: { report: unknown }) => h.report)).toEqual([said(0.5)]);
    const month = JSON.parse(
      textOf(
        await client.callTool({ name: "get_report", arguments: { strategy: "Reads-1", days: 30 } }),
      ),
    );
    expect(month.history.map((h: { report: unknown }) => h.report)).toEqual([said(0.4), said(0.5)]);

    const theirs = await client.callTool({
      name: "get_report",
      arguments: { strategy: "Reads-2" },
    });
    expect(theirs.isError).toBe(true);
    expect(textOf(theirs)).toContain("not found: Reads-2");
    const far = await client.callTool({
      name: "get_report",
      arguments: { strategy: "Reads-1", days: 91 },
    });
    expect(far.isError).toBe(true);
    expect(calls.filter((c) => c.method === "agentReport").map((c) => c.args)).toEqual([
      ["Reads-1", undefined],
      ["Reads-1", 30],
      ["Reads-2", undefined],
    ]);
    expect((await audit(a.id)).filter((r) => r.tool === "get_report").map((r) => r.status)).toEqual(
      ["ok", "ok", "refused_404", "rejected"],
    );
  });

  test("an agent proposes a card over its own source; it is only proposed until a human shows it", async () => {
    const url = await endpoint();
    const a = await identity();
    const b = await identity();
    await agentStrategy(store.mainAdmin, { id: "Cards-1", agent: a.id });
    await agentStrategy(store.mainAdmin, { id: "Cards-2", agent: b.id });
    const client = await connect(url, a.token);

    const stored = await client.callTool({
      name: "submit_card",
      arguments: { card: card("iv-line", "Cards-1") },
    });
    expect(JSON.parse(textOf(stored))).toEqual({ id: "iv-line", status: "proposed" });
    expect(
      (
        await sql.query(
          "SELECT source, submitted_by, shown_at FROM web.dashboard_card WHERE id = 'iv-line'",
        )
      ).rows,
    ).toEqual([{ source: "Cards-1", submitted_by: a.id, shown_at: null }]);

    const theirs = await client.callTool({
      name: "submit_card",
      arguments: { card: card("iv-theirs", "Cards-2") },
    });
    expect(theirs.isError).toBe(true);
    expect(textOf(theirs)).toContain("not found: Cards-2");
    const wrong = await client.callTool({
      name: "submit_card",
      arguments: { card: { ...card("iv-bar", "Cards-1"), view: { kind: "bar" } } },
    });
    expect(textOf(wrong)).toContain("not a card: ");
    expect(
      (await sql.query("SELECT id FROM web.dashboard_card WHERE id IN ('iv-theirs', 'iv-bar')"))
        .rows,
    ).toEqual([]);

    const rows = (await audit(a.id)).filter((r) => r.tool === "submit_card");
    expect(rows.map((r) => r.status)).toEqual(["ok", "refused_404", "refused_400"]);
    expect(rows[0].summary).toMatchObject({ card: { id: "iv-line", type: "dashboard_card" } });
    // The title is free text: the log keeps its hash, not its words.
    expect(JSON.stringify(rows)).not.toContain("隐含波动率");
  });

  test("a read-only token reads a report and cannot propose a card; neither tool shows or removes one", async () => {
    const url = await endpoint();
    const a = await identity(["read"]);
    await agentStrategy(store.mainAdmin, { id: "Cards-3", agent: a.id });

    expect((await post(url, a.token, "get_report", { strategy: "Cards-3" })).status).toBe(200);
    expect(
      (await post(url, a.token, "submit_card", { card: card("iv-ro", "Cards-3") })).status,
    ).toBe(403);
    const proposer = await identity(["propose"]);
    expect((await post(url, proposer.token, "get_report", { strategy: "Cards-3" })).status).toBe(
      403,
    );

    const { tools } = await (await connect(url, a.token)).listTools();
    expect(tools.map((t) => t.name).filter((n) => /show|remove|confirm/i.test(n))).toEqual([]);
    const described = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
    expect(described("submit_card")).toContain(
      "a human decides on the console whether the card is shown",
    );
    expect(described("submit_manifest")).toContain("A data source's manifest is taken here too");
    const manifest = String(
      (
        tools.find((t) => t.name === "submit_manifest")?.inputSchema?.properties?.manifest as
          | { description?: string }
          | undefined
      )?.description,
    );
    for (const field of ["source_manifest", "run", "every_secs", "max_age_secs", "read_key"]) {
      expect(manifest).toContain(`"${field}"`);
    }
  });

  test("a source manifest is stored like a strategy's and listed as a source", async () => {
    const url = await endpoint();
    const a = await identity();
    const client = await connect(url, a.token);
    const manifest = source({ id: "Source-Mcp-1" });
    await client.callTool({ name: "submit_code_bundle", arguments: { bundle: BUNDLE } });

    const stored = await client.callTool({ name: "submit_manifest", arguments: { manifest } });
    expect(JSON.parse(textOf(stored))).toMatchObject({ hash: hashOf(manifest) });
    const listed = JSON.parse(
      textOf(await client.callTool({ name: "list_strategies", arguments: {} })),
    );
    expect(listed).toEqual([
      expect.objectContaining({ id: "Source-Mcp-1", source: true, enabled: false, readKey: null }),
    ]);
    const asked = await client.callTool({
      name: "request_enable",
      arguments: { strategy: "Source-Mcp-1", manifest: hashOf(manifest) },
    });
    expect(asked.isError).not.toBe(true);
    expect(
      (await sql.query("SELECT enabled FROM strategies WHERE id = 'Source-Mcp-1'")).rows,
    ).toEqual([{ enabled: false }]);
  });
});

describe("what the console refuses", () => {
  test("reaches the agent with the reason", async () => {
    const url = await endpoint();
    const a = await identity();
    await agentStrategy(store.mainAdmin, { id: "Idle-1", agent: a.id });
    const client = await connect(url, a.token);

    const missing = await client.callTool({
      name: "get_strategy",
      arguments: { strategy: "Other-1" },
    });
    const notLive = await client.callTool({
      name: "submit_order_request",
      arguments: {
        request: {
          version: 2,
          type: "order_request",
          strategy: "Idle-1",
          request_id: "req-00000001",
          action: { kind: "cancel", parent: "req-00000000" },
        },
      },
    });
    const invalid = await client.callTool({ name: "submit_manifest", arguments: { manifest: {} } });

    expect([missing.isError, notLive.isError, invalid.isError]).toEqual([true, true, true]);
    expect(textOf(missing)).toBe("Refused (404): not found: Other-1");
    expect(textOf(notLive)).toBe("Refused (403): Idle-1 is not live: a human has not approved it");
    expect(textOf(invalid)).toMatch(/^Refused \(400\): not a manifest: /);
  });

  test("tells the agent nothing of a database that fails, and that sending again is safe", async () => {
    const away = new pg.Pool({ connectionString: "postgresql://nobody@127.0.0.1:1/none" });
    const url = await serveWith(new ConsoleService(new PgConsoleTables(away, itemStore())));
    const a = await identity();
    const client = await connect(url, a.token);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const broken = await client.callTool({ name: "list_strategies", arguments: {} });
    const locked = await client.callTool({ name: "get_manifest", arguments: { hash: HASH } });

    errors.mockRestore();
    await away.end();
    for (const result of [broken, locked]) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        "The service did not answer, so whether this was stored is unknown. Sending the same thing again is safe: records are stored by hash and an order request_id is decided once.",
      );
      expect(textOf(result)).not.toContain("127.0.0.1");
    }
    expect((await audit(a.id)).at(-1)).toMatchObject({ status: "unavailable", detail: null });
  });
});

describe("rate limits", () => {
  test("refuse an agent's requests after the limit, with the reason, and recover a minute later", async () => {
    const url = await endpoint({ requestsPerMinute: 3, ordersPerMinute: 1000 });
    const a = await identity();
    const b = await identity();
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
    expect(calls.filter((c) => c.agent === a.id)).toHaveLength(4);
  });

  test("hold order requests to a tighter limit of their own", async () => {
    const url = await endpoint({ requestsPerMinute: 1000, ordersPerMinute: 2 });
    const a = await identity();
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

    const limited = (r: { content?: unknown }) => textOf(r).startsWith("rate limit");
    expect(results.map(limited)).toEqual([false, false, true]);
    expect(textOf(results[2])).toMatch(
      /^rate limit: at most 2 order requests per minute for one agent/,
    );
    expect(reading.isError).not.toBe(true);
    expect(limited(later)).toBe(false);
    const sent = calls.filter((c) => c.method === "submitOrderRequest").map((c) => c.args[0]);
    expect(sent).toEqual([{ request: { n: 0 } }, { request: { n: 1 } }, { request: { n: 3 } }]);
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
      version: 2,
      type: "strategy_manifest",
      id: "Alpha-1",
      description: "FREE TEXT",
      code: { hash: "f".repeat(64), entry: "HIDDEN:Strategy" },
    };
    const client = await connect(url, a.token);

    await client.listTools();
    await client.callTool({ name: "submit_code_bundle", arguments: { bundle } });
    await client.callTool({
      name: "submit_manifest",
      arguments: { manifest },
    });
    await client.callTool({ name: "get_strategy", arguments: { strategy: "Other-1" } });
    await post(url, a.token, "submit_order_request", { request: { note: "HIDDEN" } });
    await post(url, a.token, "approve_manifest", { manifest: HASH });
    for (let i = 0; i < 4; i++) await post(tight, a.token, "list_strategies", {});

    const rows = await audit(a.id);
    const logged = rows.filter((r) => r.method !== "server/discover");
    expect(logged.map((r) => [r.method, r.tool, r.status])).toEqual([
      ["tools/list", null, "ok"],
      ["tools/call", "submit_code_bundle", "ok"],
      ["tools/call", "submit_manifest", "refused_400"],
      ["tools/call", "get_strategy", "refused_404"],
      ["tools/call", "submit_order_request", "insufficient_scope"],
      ["tools/call", "approve_manifest", "rejected"],
      ["tools/call", "list_strategies", "ok"],
      // The minute's first refusal is kept; the two after it are not, so a flood cannot fill the log.
      ["-", null, "rate_limited"],
    ]);
    const stored = logged[1].summary as {
      bundle: { sha256: string; bytes: number; files: number; type: string };
    };
    expect(stored.bundle.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.bundle.bytes).toBeGreaterThan(1000);
    expect(stored.bundle.files).toBe(2);
    expect(stored.bundle.type).toBe("code_bundle");
    expect(logged[1].detail).toBe(`hash ${stored.bundle.sha256}`);
    expect(logged[2].summary).toMatchObject({ manifest: { id: "Alpha-1" } });
    expect(logged[2].detail).toMatch(/^not a manifest: /);
    expect(logged[3].summary).toEqual({ strategy: "Other-1" });
    const everything = JSON.stringify(rows);
    for (const leaked of ["SECRET_SAUCE", "never in the log", "FREE TEXT", "HIDDEN", a.token]) {
      expect(everything).not.toContain(leaked);
    }
    expect(everything.length).toBeLessThan(6000);
  });

  test("cannot be changed or emptied", async () => {
    const url = await endpoint();
    const a = await identity();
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
      "权限须从 read、propose、trade 中选至少一项",
    );
    await expect(
      createIdentity(HUMAN, { name: "n2", scopes: ["read", "approve"], days: 30 }),
    ).rejects.toThrow("权限须从 read、propose、trade 中选至少一项");
    await expect(
      createIdentity(HUMAN, { name: taken, scopes: ["read"], days: 30 }),
    ).rejects.toThrow(`名称 ${taken} 已被别的 Agent 用过`);
    await expect(createIdentity(HUMAN, { name: "n3", scopes: ["read"], days: 0 })).rejects.toThrow(
      "有效期须为 1 到 365 的整数天数",
    );
    await expect(
      createIdentity(HUMAN, { name: "n4", scopes: ["read"], days: 366 }),
    ).rejects.toThrow("有效期须为 1 到 365 的整数天数");
  });
});
