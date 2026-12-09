// Agent identities and their bearer tokens. A human makes, renews and revokes them from the
// console; the MCP endpoint only ever checks one. Nothing here approves anything: an
// identity lets an agent propose and ask, and every effect still needs a passkey.
import { randomBytes } from "node:crypto";
import { desc, eq, max, sql } from "drizzle-orm";
import { MAX_TOKEN_DAYS, TOKEN_PREFIX, auth, db } from "./auth.ts";
import { agent, apikey, mcpAudit, user } from "./schema.ts";

export const SCOPES = ["read", "propose", "trade"] as const;
export type Scope = (typeof SCOPES)[number];

const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/;
const DAY_SECONDS = 24 * 60 * 60;
// The plugin's permission statement that holds an identity's scopes.
const RESOURCE = "mcp";

export interface Identity {
  id: string;
  name: string;
  createdAt: string;
  revokedAt: string | null;
  scopes: Scope[];
  expiresAt: string | null;
  lastUsedAt: string | null;
}

/** What a valid token stands for. */
export interface Verified {
  agent: string;
  token: string;
  scopes: Scope[];
  expiresAt: Date;
}

export class BadInput extends Error {}

function scopesOf(value: unknown): Scope[] {
  if (!Array.isArray(value)) throw new BadInput("scopes: expected a list");
  const picked = SCOPES.filter((s) => value.includes(s));
  if (picked.length === 0 || picked.length !== new Set(value).size) {
    throw new BadInput(`scopes: one or more of ${SCOPES.join(", ")}`);
  }
  return picked;
}

function daysOf(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_TOKEN_DAYS
  ) {
    throw new BadInput(`expiry: a whole number of days from 1 to ${MAX_TOKEN_DAYS}`);
  }
  return value;
}

function storedScopes(permissions: string | null): Scope[] {
  try {
    const held = (JSON.parse(permissions ?? "{}") as { [RESOURCE]?: unknown })[RESOURCE];
    return SCOPES.filter((s) => Array.isArray(held) && held.includes(s));
  } catch {
    return [];
  }
}

const ofAgent = (id: string) => sql`(${apikey.metadata})::jsonb ->> 'agent' = ${id}`;

async function issue(by: string, id: string, name: string, scopes: Scope[], seconds: number) {
  const made = await auth().api.createApiKey({
    body: {
      userId: by,
      name,
      expiresIn: seconds,
      permissions: { [RESOURCE]: scopes },
      metadata: { agent: id },
    },
  });
  return made.key;
}

/** A new identity and its first token. The token is returned once and stored only hashed. */
export async function createIdentity(
  by: string,
  input: { name: unknown; scopes: unknown; days: unknown },
): Promise<{ id: string; token: string }> {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!NAME.test(name)) {
    throw new BadInput("name: 1 to 32 letters, digits, spaces, dots, dashes or underscores");
  }
  const scopes = scopesOf(input.scopes);
  const days = daysOf(input.days);
  const id = `agt_${randomBytes(12).toString("hex")}`;
  const taken = await db()
    .insert(agent)
    .values({ id, name, scopes, tokenDays: days, createdBy: by })
    .onConflictDoNothing({ target: agent.name })
    .returning({ id: agent.id });
  // A revoked identity keeps its name, so the audit log never shows two agents under one.
  if (taken.length === 0) throw new BadInput(`name: ${name} is or was another identity`);
  return { id, token: await issue(by, id, name, scopes, days * DAY_SECONDS) };
}

/**
 * A fresh token for the same identity, with the scopes and lifetime it was made with; every
 * earlier token stops working at once. The agent keeps its strategies: the engine knows it
 * by the identity, not by the token.
 */
export async function renewToken(by: string, id: string): Promise<{ token: string }> {
  const [row] = await db().select().from(agent).where(eq(agent.id, id));
  if (!row || row.revokedAt !== null) throw new BadInput("no such identity, or it is revoked");
  await db().update(apikey).set({ enabled: false }).where(ofAgent(id));
  const token = await issue(by, id, row.name, scopesOf(row.scopes), row.tokenDays * DAY_SECONDS);
  return { token };
}

/** Ends an identity for good: its tokens are refused from the next request on. */
export async function revokeIdentity(by: string, id: string): Promise<void> {
  const done = await db()
    .update(agent)
    .set({ revokedBy: by, revokedAt: new Date() })
    .where(sql`${agent.id} = ${id} AND ${agent.revokedAt} IS NULL`)
    .returning({ id: agent.id });
  if (done.length === 0) throw new BadInput("no such identity, or it is revoked already");
  await db().update(apikey).set({ enabled: false }).where(ofAgent(id));
}

export async function listIdentities(): Promise<Identity[]> {
  const agents = await db().select().from(agent).orderBy(desc(agent.createdAt));
  const tokens = await db().select().from(apikey).where(eq(apikey.enabled, true));
  // The plugin drops a token's row once it has expired, so last use comes from the log.
  const used = await db()
    .select({ agent: mcpAudit.agent, at: max(mcpAudit.at) })
    .from(mcpAudit)
    .groupBy(mcpAudit.agent);
  return agents.map((a) => {
    const current = tokens.find(
      (t) => (JSON.parse(t.metadata ?? "{}") as { agent?: string }).agent === a.id,
    );
    return {
      id: a.id,
      name: a.name,
      createdAt: a.createdAt.toISOString(),
      revokedAt: a.revokedAt?.toISOString() ?? null,
      scopes: SCOPES.filter((s) => a.scopes.includes(s)),
      expiresAt: current?.expiresAt?.toISOString() ?? null,
      lastUsedAt: used.find((u) => u.agent === a.id)?.at?.toISOString() ?? null,
    };
  });
}

/**
 * The identity behind a bearer token, or null when the token is unknown, expired, replaced
 * or revoked. Read from the database on every request, so a revocation holds at once.
 */
export async function verifyToken(token: string): Promise<Verified | null> {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 256) return null;
  const checked = await auth().api.verifyApiKey({ body: { key: token } });
  if (!checked.valid || checked.key === null) return null;
  const { id, expiresAt, permissions, metadata } = checked.key;
  const owner = (metadata as { agent?: unknown } | null)?.agent;
  // A token must name an identity that exists and is not revoked, and must expire.
  if (typeof owner !== "string" || !expiresAt) return null;
  const [row] = await db().select().from(agent).where(eq(agent.id, owner));
  if (!row || row.revokedAt !== null) return null;
  return {
    agent: row.id,
    token: id,
    scopes: storedScopes(JSON.stringify(permissions ?? {})),
    expiresAt: new Date(expiresAt),
  };
}

/**
 * Every submitter's name by its id: agent identities, revoked ones included (a strategy
 * outlives its agent), and the humans who started a strategy from a template.
 */
export async function identityNames(): Promise<Record<string, string>> {
  const [agents, humans] = await Promise.all([
    db().select({ id: agent.id, name: agent.name }).from(agent),
    db().select({ id: user.id, email: user.email }).from(user),
  ]);
  return Object.fromEntries([
    ...agents.map((r) => [r.id, r.name]),
    ...humans.map((r) => [`human:${r.id}`, `人工 · ${r.email}`]),
  ]);
}
