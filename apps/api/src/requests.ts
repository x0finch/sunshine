import { secretOf } from "@sunshine/capabilities/sign";
import type { RequestState } from "@sunshine/shared/views";
import { newSecret, secretHash } from "@sunshine/shared/bytes";
import { initial } from "@sunshine/shared/machine";
import {
  ANSWERED_HERE,
  challengeText,
  Envelope,
  needsPasskey,
  SEALED,
  secondsFor,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { and, eq, inArray, ne } from "drizzle-orm";
import { addressOf, giveKey } from "./auth.ts";
import { CHANGED, dbOf } from "./db.ts";
import { DAY, iso, Refusal, type Env } from "./env.ts";
import { nudge } from "./line.ts";
import { signer } from "./passkeys.ts";
import { agents, lockedKeys, requests, user } from "./schema.ts";
import { move } from "./state.ts";

const stored = async (env: Env, id: string): Promise<RequestState | null> => {
  const { id: key, state, answer } = requests;
  const found = await dbOf(env)
    .select({ id: key, state, answer })
    .from(requests)
    .where(eq(key, id));
  return found[0] ?? null;
};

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
  const { request, assertion, sealed, locked } = parsed.data;
  const before = await stored(env, request.id);
  if (before !== null) return before;
  const deadline = Date.parse(request.expiresAt);
  if (deadline <= Date.now()) throw new Refusal(400, "请求已经过期，请再试一次");
  if (deadline > Date.now() + (secondsFor(request.kind) + 30) * 1000)
    throw new Refusal(400, "请求的有效期太长");
  if (needsPasskey(request.kind)) {
    const who =
      assertion && (await signer(env, assertion, await challengeText(request), env.ORIGIN));
    if (who?.role !== "owner") throw new Refusal(403, "没有管理员的通行密钥验证");
  }
  if (SEALED.has(request.kind) !== (sealed !== null)) throw new Refusal(400, "签名和请求对不上");
  const kept = request.kind === "addKey" ? secretOf(request.capability, request.secret) : null;
  if (request.kind === "addKey" && kept === null) throw new Refusal(400, "没有这种密钥");
  const keeps = kept?.signing === "manual";
  if (keeps !== (locked !== null)) throw new Refusal(400, "密钥和请求对不上");
  const db = dbOf(env);
  const insert = db.insert(requests).values({
    id: request.id,
    kind: request.kind,
    target: request.target,
    request: JSON.stringify(request),
    assertion: assertion && JSON.stringify(assertion),
    sealed: sealed && JSON.stringify(sealed),
    state: initial("request"),
    deadline: request.expiresAt,
    createdAt: iso(),
  });
  const keep =
    locked === null
      ? []
      : [
          db.insert(lockedKeys).values({
            id: request.target,
            credential: locked.credential,
            iv: locked.iv,
            data: locked.data,
          }),
        ];
  await db.batch([insert, ...keep]);
  if (!ANSWERED_HERE.has(request.kind)) {
    await nudge(env);
    return readRequest(env, request.id);
  }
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
  const db = dbOf(env);
  const answered = db
    .update(requests)
    .set({ answer: text })
    .where(and(eq(requests.id, id), CHANGED));
  await move(db, "request", id, ok ? "APPLIED" : "REFUSED", { and: answered });
}

async function answer(env: Env, r: OwnerRequest): Promise<string | undefined> {
  const db = dbOf(env);
  if (r.kind === "removeAgent" || r.kind === "removeViewer") {
    if (r.kind === "removeViewer") {
      // The owner and the engine are kept beside those who look on, and are not removed as one.
      const who = await db.select({ role: user.role }).from(user).where(eq(user.id, r.target));
      if (who[0]?.role !== "viewer") throw new Refusal(404, "没有这个访客");
    }
    const moved = await move(
      db,
      r.kind === "removeAgent" ? "agent" : "viewer",
      r.target,
      "REMOVED",
    );
    if (moved === null) throw new Refusal(409, "已经移除了");
    return undefined;
  }
  const [named, called] = await db.batch([
    db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.name, r.target), inArray(agents.state, ["added", "active"])))
      .limit(1),
    db
      .select({ id: user.id })
      .from(user)
      .where(
        and(
          eq(user.name, r.target),
          // The engine is kept beside them and is nobody a name is taken by.
          ne(user.role, "engine"),
          inArray(user.state, ["invited", "active"]),
        ),
      )
      .limit(1),
  ]);
  if (named.length + called.length > 0) throw new Refusal(409, "这个名字已经用了");
  const id = crypto.randomUUID();
  const deadline = iso(Date.now() + 7 * DAY);
  if (r.kind === "addAgent") {
    const made = {
      ...{ id, name: r.target, deadline, createdAt: iso(), state: initial("agent") },
      // The table asks for one until the old tables go; the credential is Better Auth's.
      credentialHash: `kept by Better Auth: ${id}`,
    };
    await db.insert(agents).values(made);
    try {
      return await giveKey(env, id, r.target);
    } catch (e) {
      // Without a credential it is no agent: nothing of it is left, and it can be added again.
      await db.delete(agents).where(eq(agents.id, id));
      throw e;
    }
  }
  // Invited with a secret of the Worker's own: it lets one passkey be made, and is no credential.
  const secret = newSecret();
  const at = new Date();
  await db.insert(user).values({
    ...{ id, name: r.target, email: addressOf(id), createdAt: at, updatedAt: at },
    ...{ role: "viewer", state: initial("viewer"), deadline },
    inviteHash: await secretHash(secret),
  });
  return secret;
}
