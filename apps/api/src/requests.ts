import { newSecret, secretHash } from "@sunshine/shared/bytes";
import { initial } from "@sunshine/shared/machine";
import {
  ANSWERED_HERE,
  challengeText,
  Envelope,
  needsPasskey,
  REQUEST_SECONDS,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { DAY, iso, Refusal, type Env } from "./env.ts";
import { signer } from "./passkeys.ts";
import { move } from "./state.ts";

export interface RequestState {
  id: string;
  state: string;
  answer: string;
  /** A credential or link just made; given in this one answer and stored nowhere. */
  secret?: string;
}

const stored = (env: Env, id: string) =>
  env.DB.prepare("SELECT id, state, answer FROM requests WHERE id = ?")
    .bind(id)
    .first<RequestState>();

export async function readRequest(env: Env, id: string): Promise<RequestState> {
  const r = await stored(env, id);
  if (r === null) throw new Refusal(404, "没有这个请求");
  return r;
}

/** Takes what the owner asked. The same request sent twice is one request. */
export async function take(env: Env, body: unknown): Promise<RequestState> {
  const parsed = Envelope.safeParse(body);
  if (!parsed.success)
    throw new Refusal(400, `请求的格式不对：${parsed.error.issues[0]?.message ?? ""}`);
  const { request, assertion, sealed } = parsed.data;
  const before = await stored(env, request.id);
  if (before !== null) return before;
  const deadline = Date.parse(request.expires_at);
  if (deadline <= Date.now()) throw new Refusal(400, "请求已经过期，请再试一次");
  if (deadline > Date.now() + (REQUEST_SECONDS + 30) * 1000)
    throw new Refusal(400, "请求的有效期太长");
  if (needsPasskey(request.kind)) {
    const origin = request.kind === "sign_order" ? env.SIGN_ORIGIN : env.ORIGIN;
    const who = assertion && (await signer(env, assertion, await challengeText(request), origin));
    if (who?.role !== "owner") throw new Refusal(403, "没有主人的通行密钥验证");
  }
  if ((request.kind === "sign_order") !== (sealed !== null))
    throw new Refusal(400, "签名和请求对不上");
  await env.DB.prepare(
    "INSERT INTO requests (id, kind, target, request, assertion, sealed, state, deadline, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      request.id,
      request.kind,
      request.target,
      JSON.stringify(request),
      assertion && JSON.stringify(assertion),
      sealed && JSON.stringify(sealed),
      initial("request"),
      request.expires_at,
      iso(),
    )
    .run();
  if (!ANSWERED_HERE.has(request.kind)) return readRequest(env, request.id);
  let secret: string | undefined;
  let why = "";
  try {
    secret = await answer(env, request);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    why = e.message;
  }
  await finish(env, request.id, why === "", why);
  return { ...(await readRequest(env, request.id)), ...(secret === undefined ? {} : { secret }) };
}

export async function finish(env: Env, id: string, ok: boolean, text: string): Promise<void> {
  if ((await move(env.DB, "request", id, ok ? "APPLIED" : "REFUSED")) !== null)
    await env.DB.prepare("UPDATE requests SET answer = ? WHERE id = ?").bind(text, id).run();
}

async function answer(env: Env, r: OwnerRequest): Promise<string | undefined> {
  const db = env.DB;
  if (r.kind === "remove_agent" || r.kind === "remove_viewer") {
    const moved = await move(
      db,
      r.kind === "remove_agent" ? "agent" : "viewer",
      r.target,
      "REMOVED",
    );
    if (moved === null) throw new Refusal(409, "已经移除了");
    return undefined;
  }
  const taken = await db
    .prepare(
      "SELECT 1 FROM agents WHERE name = ?1 AND state IN ('added', 'active') UNION SELECT 1 FROM users WHERE name = ?1 AND state IN ('invited', 'active')",
    )
    .bind(r.target)
    .first();
  if (taken !== null) throw new Refusal(409, "这个名字已经用了");
  const secret = newSecret();
  const row = [
    crypto.randomUUID(),
    r.target,
    await secretHash(secret),
    iso(Date.now() + 7 * DAY),
    iso(),
  ];
  if (r.kind === "add_agent")
    await db
      .prepare(
        "INSERT INTO agents (id, name, credential_hash, deadline, created_at, state) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(...row, initial("agent"))
      .run();
  else
    await db
      .prepare(
        "INSERT INTO users (id, name, invite_hash, deadline, created_at, state, role) VALUES (?, ?, ?, ?, ?, ?, 'viewer')",
      )
      .bind(...row, initial("viewer"))
      .run();
  return secret;
}
