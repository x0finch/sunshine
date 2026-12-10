// The MCP endpoint: Streamable HTTP, one POST per JSON-RPC message, no sessions. A request is
// served only for a bearer token a human issued; the agent it stands for comes from the
// console's database and is the only identity any call acts for.
import {
  McpServer,
  OAuthError,
  OAuthErrorCode,
  createMcpHandler,
  originValidationResponse,
  requireBearerAuth,
  type AuthInfo,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { MCP_QUOTA_TEXT, databaseTrouble } from "../../database-trouble.ts";
import { verifyToken, type Scope, type Verified } from "../agents.ts";
import { queriesSent } from "../db.ts";
import { consoleService } from "../console.ts";
import { Refusal, type ConsoleService } from "../service.ts";
import { record, summarize, type Audit } from "./audit.ts";
import { limitsFromEnv, type Limits, type Refusal as LimitRefusal } from "./limits.ts";
import { INSTRUCTIONS, TOOLS, type ToolSpec } from "./tools.ts";

export interface McpDeps {
  verify: (token: string) => Promise<Verified | null>;
  service: ConsoleService;
  audit: Audit;
  limits: Limits;
  /** The console's own host name: a browser page of any other origin is refused. */
  host: string;
  /** How many database queries this process has sent so far for the current request. */
  queries?: () => number;
}

// A code bundle is up to 1 MiB of text, escaped in JSON; the JSON-RPC envelope adds a little.
const MAX_BODY = 8 * 1024 * 1024 + 64 * 1024;
const NAME = /^[A-Za-z0-9_./-]{1,64}$/;

/** How one request ended, for its audit row; a tool sets it while it runs. */
interface Outcome {
  status: string | null;
  detail: string | null;
}

interface Caller {
  agent: string;
  scopes: Scope[];
  outcome: Outcome;
}

/** What a request is told when its limits cannot be checked. */
const UNCOUNTED: LimitRefusal = {
  reason:
    "The request limits cannot be checked right now, so nothing is let in; try again in a minute.",
  retryAfterSeconds: 60,
  first: false,
};

const failed = (text: string): CallToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

function rpcError(
  status: number,
  id: unknown,
  code: number,
  message: string,
  headers?: HeadersInit,
) {
  const body = {
    jsonrpc: "2.0",
    id: typeof id === "string" || typeof id === "number" ? id : null,
    error: { code, message },
  };
  return Response.json(body, { status, headers });
}

async function run(
  spec: ToolSpec,
  args: unknown,
  who: Caller,
  deps: McpDeps,
): Promise<CallToolResult> {
  const { outcome } = who;
  if (!who.scopes.includes(spec.scope)) {
    outcome.status = "insufficient_scope";
    return failed(
      `This identity lacks the scope "${spec.scope}". Only a human can issue a token that has it.`,
    );
  }
  if (spec.name === "submit_order_request") {
    const refusal = await deps.limits.order(who.agent).catch((e: unknown) => {
      console.error("mcp: the limits did not answer:", e instanceof Error ? e.message : e);
      return UNCOUNTED;
    });
    if (refusal !== null) {
      outcome.status = "order_rate_limited";
      return failed(refusal.reason);
    }
  }
  let result: unknown;
  try {
    result = await spec.call(args as never)(deps.service, who.agent);
  } catch (e) {
    if (e instanceof Refusal) {
      outcome.status = `refused_${e.status}`;
      outcome.detail = e.message;
      return failed(`Refused (${e.status}): ${e.message.slice(0, 500)}`);
    }
    // A database that did not answer; what it was is for the console's log only.
    console.error(`mcp: ${spec.name} failed:`, e instanceof Error ? e.message : e);
    if (databaseTrouble(e) === "quota") {
      outcome.status = "quota_spent";
      return failed(MCP_QUOTA_TEXT);
    }
    outcome.status = "unavailable";
    return failed(
      "The service did not answer, so whether this was stored is unknown. Sending the same thing again is safe: records are stored by hash and an order request_id is decided once.",
    );
  }
  outcome.status = "ok";
  const made = result as { hash?: unknown; status?: unknown } | null;
  if (typeof made?.hash === "string") outcome.detail = `hash ${made.hash}`;
  else if (typeof made?.status === "string") outcome.detail = `status ${made.status}`;
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

function server(who: Caller, deps: McpDeps): McpServer {
  const mcp = new McpServer({ name: "sunshine", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  for (const spec of TOOLS) {
    mcp.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.input,
        annotations: {
          readOnlyHint: spec.scope === "read",
          destructiveHint: false,
          idempotentHint: true,
        },
        // The specification's answer to a token without the scope: 403 with a challenge.
        scopeChallenge: () => {
          if (who.scopes.includes(spec.scope)) return undefined;
          who.outcome.status = "insufficient_scope";
          return {
            scopes: [spec.scope],
            errorDescription: `This tool needs the scope ${spec.scope}; only a human can issue a token that has it.`,
          };
        },
      },
      (args: unknown) => run(spec, args, who, deps),
    );
  }
  return mcp;
}

export function createMcpEndpoint(deps: McpDeps): (request: Request) => Promise<Response> {
  // The token check reads the database; when that fails the gate answers a bare 500, so the
  // check notes a spent quota for the answer to say so.
  const gateFor = (noted: { quota: boolean }) =>
    requireBearerAuth({
      verifier: {
        verifyAccessToken: (token) =>
          verifyAccess(token).catch((e: unknown) => {
            noted.quota = databaseTrouble(e) === "quota";
            throw e;
          }),
      },
    });
  const verifyAccess = async (token: string): Promise<AuthInfo> => {
    const who = await deps.verify(token);
    if (who === null) {
      throw new OAuthError(
        OAuthErrorCode.InvalidToken,
        "The token is unknown, expired, replaced or revoked. Ask the human for a new one.",
      );
    }
    // The secret goes no further than this check: handlers see the token's id.
    return {
      token: who.token,
      clientId: who.agent,
      scopes: who.scopes,
      expiresAt: Math.floor(who.expiresAt.getTime() / 1000),
    };
  };
  const mcp = createMcpHandler(
    (ctx) => {
      const caller = (ctx.authInfo?.extra as { caller?: Caller } | undefined)?.caller;
      if (caller === undefined) throw new Error("no agent for this request");
      return server(caller, deps);
    },
    {
      // Clients of the 2025 revisions are served too, each request by itself.
      legacy: "stateless",
      maxRequestBodySize: MAX_BODY,
      onerror: (e) => console.error("mcp:", e.message),
    },
  );

  const answer = async (request: Request): Promise<Response> => {
    const foreign = originValidationResponse(request, [deps.host]);
    if (foreign) return foreign;
    const noted = { quota: false };
    const auth = await gateFor(noted)(request);
    if (noted.quota) return rpcError(503, null, -32000, MCP_QUOTA_TEXT);
    if (auth instanceof Response) return auth;
    const agent = auth.clientId;
    const entry = { agent, token: auth.token, tool: null as string | null, summary: {} };

    // Nothing is let in that could not be counted.
    const refusal = await deps.limits.request(agent).catch((e: unknown) => {
      console.error("mcp: the limits did not answer:", e instanceof Error ? e.message : e);
      return UNCOUNTED;
    });
    if (refusal !== null) {
      // One row per minute says the agent ran into the limit; a flood must not fill the log.
      if (refusal.first) {
        await deps
          .audit({ ...entry, method: "-", status: "rate_limited", detail: null })
          .catch((e) =>
            console.error("mcp: audit log failed:", e instanceof Error ? e.message : e),
          );
      }
      return rpcError(429, null, -32000, refusal.reason, {
        "retry-after": String(refusal.retryAfterSeconds),
      });
    }
    let message: {
      id?: unknown;
      method?: unknown;
      params?: { name?: unknown; arguments?: unknown };
    } = {};
    let method = "-";
    const outcome: Outcome = { status: null, detail: null };
    const settle = async (response: Response): Promise<Response> => {
      // The answer is read to its end before it is logged and sent, so a tool has finished
      // and set the outcome by then.
      const body = await response.arrayBuffer();
      const calling = method === "tools/call";
      const name = message.params?.name;
      const unhandled = calling ? "rejected" : response.ok ? "ok" : `http_${response.status}`;
      try {
        await deps.audit({
          ...entry,
          method,
          tool: calling && typeof name === "string" && NAME.test(name) ? name : null,
          summary: calling ? summarize(message.params?.arguments) : {},
          status: outcome.status ?? unhandled,
          detail: outcome.detail,
        });
      } catch (e) {
        // A call that cannot be logged is not answered. Repeating it is safe (see `run`).
        console.error("mcp: audit log failed:", e instanceof Error ? e.message : e);
        const quota = databaseTrouble(e) === "quota";
        return rpcError(
          503,
          message.id,
          -32000,
          quota ? MCP_QUOTA_TEXT : "The audit log is unavailable; try again later.",
        );
      }
      return new Response(body.byteLength === 0 ? null : body, {
        status: response.status,
        headers: response.headers,
      });
    };

    if (request.method !== "POST") {
      return settle(rpcError(405, null, -32000, "Method not allowed.", { allow: "POST" }));
    }
    const text =
      Number(request.headers.get("content-length") ?? 0) > MAX_BODY ? null : await request.text();
    if (text === null || Buffer.byteLength(text) > MAX_BODY) {
      return settle(rpcError(413, null, -32600, "The request is too large."));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return settle(rpcError(400, null, -32700, "The body is not JSON."));
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      // One message per request, so each is counted and logged by itself.
      return settle(
        rpcError(400, null, -32600, "Send one JSON-RPC message per request, not a batch."),
      );
    }
    message = parsed;
    if (typeof message.method === "string" && NAME.test(message.method)) method = message.method;
    if (method === "subscriptions/listen") {
      // The tool list never changes, and a stream that stays open could not be logged.
      return settle(rpcError(200, message.id, -32601, "This server sends no notifications."));
    }
    const caller: Caller = { agent, scopes: auth.scopes as Scope[], outcome };
    return settle(
      await mcp.fetch(request, { authInfo: { ...auth, extra: { caller } }, parsedBody: message }),
    );
  };

  // Each request is charged what it sent, the token check and the audit row included; a
  // budget that cannot be charged is reported and does not change the answer.
  return async (request) => {
    const sent = deps.queries ?? queriesSent;
    const before = sent();
    try {
      return await answer(request);
    } finally {
      const cost = sent() - before;
      if (cost > 0) {
        await deps.limits
          .spend(cost)
          .catch((e) =>
            console.error("mcp: charging the budget failed:", e instanceof Error ? e.message : e),
          );
      }
    }
  };
}

let endpoint: ((request: Request) => Promise<Response>) | undefined;

export function mcpEndpoint(request: Request): Promise<Response> {
  const url = process.env.BETTER_AUTH_URL;
  if (!url) throw new Error("BETTER_AUTH_URL is not set");
  endpoint ??= createMcpEndpoint({
    verify: verifyToken,
    service: consoleService(),
    audit: record,
    limits: limitsFromEnv(),
    host: new URL(url).hostname,
  });
  return endpoint(request);
}
