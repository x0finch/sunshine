// The audit log of MCP requests: who asked for what and how it ended, never the content.
import { createHash } from "node:crypto";
import canonicalize from "canonicalize";
import { db } from "../auth.ts";
import { mcpAudit } from "../schema.ts";

export type Summary = { [key: string]: string | number | Summary };

export interface AuditEntry {
  agent: string;
  token: string;
  method: string;
  tool: string | null;
  summary: Summary;
  status: string;
  detail: string | null;
}

const ID_LIKE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_KEYS = 8;
// Members of a submitted record that name it; each is kept only when it looks like an id.
const NAMING = ["type", "id", "mode", "strategy", "request_id", "previous"];

function digest(value: unknown): { sha256: string; bytes: number } {
  // RFC 8785, so for a manifest or a code bundle this is the hash the engine stores it under.
  const text = Buffer.from(canonicalize(value) ?? "null");
  return { sha256: createHash("sha256").update(text).digest("hex"), bytes: text.length };
}

function describe(value: unknown): string | number | Summary {
  if (typeof value === "string" && ID_LIKE.test(value)) return value;
  const out: Summary = digest(value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
  const record = value as { [key: string]: unknown };
  for (const key of NAMING) {
    const member = record[key];
    if (typeof member === "string" && ID_LIKE.test(member)) out[key] = member;
  }
  if (typeof record.files === "object" && record.files !== null) {
    out.files = Object.keys(record.files).length;
  }
  const kind = (record.action as { kind?: unknown } | null | undefined)?.kind;
  if (typeof kind === "string" && ID_LIKE.test(kind)) out.action = kind;
  return out;
}

/**
 * A tool call's arguments, bounded: ids and hashes as they are, anything else as its
 * SHA-256 and size. No code, settings or free text reaches the log.
 */
export function summarize(args: unknown): Summary {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return args === undefined ? {} : { arguments: describe(args) };
  }
  const out: Summary = {};
  const entries = Object.entries(args);
  for (const [key, value] of entries.slice(0, MAX_KEYS)) {
    out[ID_LIKE.test(key) ? key : digest(key).sha256] = describe(value);
  }
  if (entries.length > MAX_KEYS) out.more_arguments = entries.length - MAX_KEYS;
  return out;
}

export type Audit = (entry: AuditEntry) => Promise<void>;

export const record: Audit = async (entry) => {
  await db()
    .insert(mcpAudit)
    .values({ ...entry, detail: entry.detail?.slice(0, 300) ?? null });
};
