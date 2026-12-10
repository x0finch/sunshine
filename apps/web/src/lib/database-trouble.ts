// What the console says when its databases cannot be reached. On the Workers free plan every
// query goes through Hyperdrive, which allows 100,000 a day for the whole account and then
// fails every query until 00:00 UTC
// (https://developers.cloudflare.com/hyperdrive/platform/pricing/). The documentation does not
// give the error that failure carries, so a spent quota is recognised by its wording where it
// says so, and every other failure to reach a database names the quota as a possible cause.

export type Trouble = "quota" | "unreachable";

/** The message a server function throws instead, so the browser can tell it apart. */
export const MARKER: Record<Trouble, string> = {
  quota: "database-trouble:quota",
  unreachable: "database-trouble:unreachable",
};

export const PAGE_TEXT: Record<Trouble, string> = {
  quota:
    "今天的数据库查询额度已用完（Cloudflare 免费档每天 10 万次）。额度在 UTC 00:00（北京时间 08:00）重置，在此之前控制台读写不了数据库。",
  unreachable:
    "数据库暂时连不上。如果是今天的查询额度用完了（Cloudflare 免费档每天 10 万次），会在 UTC 00:00（北京时间 08:00）恢复。",
};

/** What MCP says of a spent quota; any other failure keeps its own words (`mcp/handler.ts`). */
export const MCP_QUOTA_TEXT =
  "The console's database query quota for today is spent (Cloudflare free plan: 100,000 a day). It resets at 00:00 UTC; until then nothing can be read or stored. Sending the same thing again after that is safe: records are stored by hash and an order request_id is decided once.";

const QUOTA = /quota|daily limit|usage limit|limit (?:exceeded|reached)|exceeded .*limit/i;
// SQLSTATE classes that mean the database, not the statement, failed: connection exception,
// insufficient resources, operator intervention.
const SERVER_SIDE = /^(?:08|53|57)/;
// Socket errors from Node and workerd, and node-postgres's own words for a lost connection.
const CONNECTION =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|Connection terminated|connection error|not queryable|timeout exceeded when trying to connect|Failed to acquire a connection|Server connection attempt failed|Network connection lost|Hyperdrive/i;

function chain(e: unknown): unknown[] {
  const seen: unknown[] = [];
  let at = e;
  while (at !== undefined && at !== null && !seen.includes(at) && seen.length < 8) {
    seen.push(at);
    at = (at as { cause?: unknown }).cause;
  }
  return seen;
}

/** Whether `e`, or what caused it, is a database that could not be used at all. */
export function databaseTrouble(e: unknown): Trouble | null {
  let found: Trouble | null = null;
  for (const link of chain(e)) {
    if (typeof link !== "object" || link === null) continue;
    const { message: m, code: c } = link as { message?: unknown; code?: unknown };
    const message = typeof m === "string" ? m : "";
    const code = typeof c === "string" ? c : "";
    if (message === MARKER.quota) return "quota";
    if (message === MARKER.unreachable) found ??= "unreachable";
    const fromDatabase = SERVER_SIDE.test(code) || CONNECTION.test(`${code} ${message}`);
    if (QUOTA.test(message) && (fromDatabase || /^[0-9A-Z]{5}$/.test(code))) return "quota";
    if (fromDatabase) found ??= "unreachable";
  }
  return found;
}

/**
 * What a server function throws to the browser in place of `e`: a database that could not be
 * used becomes its marker, which `errorText` puts in words; any other error is left as it is.
 */
export function inWords(e: unknown): unknown {
  const trouble = databaseTrouble(e);
  return trouble === null ? e : new Error(MARKER[trouble]);
}
