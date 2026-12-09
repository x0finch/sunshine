// The console's two ways to the engine's control API. A human's call never carries an agent
// identity and an agent's call always does: the engine keeps the two sets of paths apart by
// that header, so this file is the only place that decides which one a request is.
const AGENT_HEADER = "x-agent-id";
const AGENT_PATHS = "/v1/agent/";

function target(path: string): { url: URL; token: string } {
  const base = process.env.ENGINE_URL;
  const token = process.env.ENGINE_CONTROL_TOKEN;
  if (!base || !token) throw new Error("ENGINE_URL and ENGINE_CONTROL_TOKEN must be set");
  return { url: new URL(path, base), token };
}

/** A request on behalf of the signed-in human. */
export async function engine(path: string, init: RequestInit = {}): Promise<Response> {
  if (path.startsWith(AGENT_PATHS)) throw new Error("a human's call cannot use an agent path");
  const { url, token } = target(path);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.delete(AGENT_HEADER);
  return fetch(url, { ...init, headers, signal: AbortSignal.timeout(5000) });
}

/**
 * A request on behalf of an agent the console has authenticated. `agent` is the identity's
 * id from the console's own database, never a value the agent sent; `path` is relative to
 * the agent paths, and its segments are escaped here.
 */
export async function agentEngine(
  agent: string,
  method: "GET" | "POST",
  segments: string[],
  body?: unknown,
): Promise<Response> {
  const { url, token } = target(AGENT_PATHS + segments.map(encodeURIComponent).join("/"));
  const headers = new Headers({ authorization: `Bearer ${token}`, [AGENT_HEADER]: agent });
  if (body !== undefined) headers.set("content-type", "application/json");
  return fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
}
