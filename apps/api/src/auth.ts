// Who somebody is. Better Auth says it: it keeps the people, their passkeys and sessions, and the
// credentials of agents and of the engine. This is the only file that calls it; the rest of the
// Worker asks here, and what somebody may do stays with the routes (index.ts). Where a machine's
// move ends somebody's sessions or an agent's credential, state.ts deletes those rows with the move.
//
// None of Better Auth's own addresses is served. The Worker's routes call it, so that nobody reaches
// a passkey's registration but through the setup code or an invitation.
import { apiKey } from "@better-auth/api-key";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { passkey as passkeys } from "@better-auth/passkey";
import { newSecret } from "@sunshine/shared/bytes";
import type { Assertion } from "@sunshine/shared/requests";
import { createHMAC } from "@better-auth/utils/hmac";
import { APIError } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import { bearer } from "better-auth/plugins/bearer";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle } from "drizzle-orm/d1";
import { dbOf, watched } from "./db.ts";
import { DAY, Refusal, type Env } from "./env.ts";
import * as schema from "./schema.ts";
import { move } from "./state.ts";

const SESSION_SECONDS = (30 * DAY) / 1000;
/** How long a call that only reads goes by what the browser holds of a session, without asking the
 * database whether it still stands. */
const REMEMBERED_SECONDS = 5 * 60;
/** Who registers a passkey, as the route that let them in says it. */
export interface Joining {
  id: string;
  name: string;
  /** The owner is made with the first passkey; one who looks on was invited before. */
  as: "owner" | "viewer";
}
/** Nobody has an address here; Better Auth asks for one. */
export const addressOf = (id: string): string => `${id}@sunshine.invalid`;

/** What went wrong on this side while Better Auth was asked: it is no fault of the caller's. */
export class Fault extends Error {}
/** The call that is being answered: whether the database failed while Better Auth was asked for it.
 * Each call has its own, so that one's failure is not another's. */
const calling = new AsyncLocalStorage<{ failed: boolean }>();

function make(env: Env) {
  // Without one Better Auth would sign with a secret everybody knows.
  if ((env.BETTER_AUTH_SECRET ?? "").length < 32)
    throw new Error("BETTER_AUTH_SECRET is missing or too short");
  // Better Auth catches a failure of the database in several places, logs it and goes on as if the
  // caller had been wrong. The database it is given says so itself, to the call it happened in.
  const db = drizzle(
    watched(env.DB, () => {
      const call = calling.getStore();
      if (call) call.failed = true;
    }),
  );
  const secure = env.ORIGIN.startsWith("https:");
  const auth = betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.ORIGIN,
    basePath: "/api/auth",
    telemetry: { enabled: false },
    database: drizzleAdapter(db, { provider: "sqlite", schema }),
    user: {
      additionalFields: {
        role: { type: "string", input: false },
        state: { type: "string", input: false },
      },
    },
    // A session ends thirty days after it began, however much it is used.
    session: {
      expiresIn: SESSION_SECONDS,
      disableSessionRefresh: true,
      // Who holds a session is kept beside it in a cookie Better Auth signs, for a few minutes: a
      // call that only reads asks the database nothing meanwhile. The owner's choice, and its
      // price: who was removed goes on reading for as long, though not changing anything
      // (`holder`).
      cookieCache: { enabled: true, maxAge: REMEMBERED_SECONDS },
    },
    // Of who signs in, neither the address nor the browser is kept: nothing here goes by them, and
    // the address would be what the caller says it is.
    databaseHooks: {
      session: {
        create: {
          before: (session) =>
            Promise.resolve({ data: { ...session, ipAddress: null, userAgent: null } }),
        },
      },
    },
    advanced: {
      cookiePrefix: "sunshine",
      useSecureCookies: secure,
      // Sent only with what the console itself asks.
      defaultCookieAttributes: { sameSite: "strict", httpOnly: true, secure, path: "/" },
    },
    plugins: [
      passkeys({
        rpID: env.RP_ID,
        rpName: "Sunshine",
        advanced: { webAuthnChallengeCookie: CHALLENGE },
        origin: env.ORIGIN,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        registration: {
          requireSession: false,
          // ES256 alone: the engine checks the same key.
          supportedAlgorithmIDs: [-7],
          // Asked for now or never: the phone keeps the trade key under a secret of this passkey.
          extensions: { prf: {} } as never,
          resolveUser: ({ context }) => joining(context),
          // The passkey is good: now, and before it is stored, whoever it is for is let in.
          afterVerification: async ({ context, ctx, user, verification }) => {
            const who = joining(context);
            // For whom Better Auth would store it, as it says itself: nobody but who was let in.
            if (user.id !== who.id) throw new APIError("FORBIDDEN", { message: NOT_YOURS });
            // One it has already is nobody's new passkey: said before anybody is let in for it.
            const credential = verification.registrationInfo?.credential.id ?? "";
            const known = await db
              .select({ id: schema.passkey.id })
              .from(schema.passkey)
              .where(eq(schema.passkey.credentialID, credential));
            if (known.length > 0) throw new APIError("CONFLICT", { message: KNOWN });
            // What the passkey was asked for and whom the route lets in now are one: an answer to
            // what was asked at the setup is no answer to an invitation.
            const sent = ctx.headers?.get(LET_IN);
            const letIn = sent ? joining(decodeURIComponent(sent)) : null;
            if (letIn?.id !== who.id || letIn.as !== who.as)
              throw new APIError("FORBIDDEN", { message: NOT_YOURS });
            if (who.as === "owner") {
              const at = new Date();
              const owner = { id: who.id, name: who.name, email: addressOf(who.id) };
              await db
                .insert(schema.user)
                .values({ ...owner, role: "owner", state: "active", createdAt: at, updatedAt: at })
                .onConflictDoNothing();
              return;
            }
            const moved = await move(db, "viewer", who.id, "PASSKEY_ADDED");
            if (moved === null) throw new APIError("CONFLICT", { message: "邀请用过了" });
          },
        },
        authentication: {
          // One who was removed keeps a passkey that opens nothing.
          afterVerification: async ({ clientData }) => {
            const [held] = await db
              .select({ state: schema.user.state })
              .from(schema.passkey)
              .innerJoin(schema.user, eq(schema.user.id, schema.passkey.userId))
              .where(eq(schema.passkey.credentialID, clientData.id));
            if (held?.state !== "active")
              throw new APIError("UNAUTHORIZED", { message: "没有认出这个通行密钥" });
          },
        },
      }),
      apiKey({
        // As long as the credentials there were before it, and made the same way.
        defaultKeyLength: 43,
        customKeyGenerator: () => newSecret(),
        rateLimit: { enabled: false },
        // As long as a request lets a name be.
        maximumNameLength: 80,
        // Of a credential its hash is kept, and none of its characters.
        startingCharactersConfig: { shouldStore: false },
      }),
      // The engine's session comes in the header an agent's credential comes in, with the
      // signature a cookie has: what the database keeps of a session does not open it.
      bearer({ requireSignature: true }),
    ],
  });
  return auth;
}
function joining(context: string | null | undefined): Joining {
  return JSON.parse(context ?? "null") as Joining;
}
/** The header in which a route says, to the hook above, whom it let in. Made here and never taken
 * from the caller. */
const LET_IN = "x-sunshine-let-in";
/** The cookie in which what was asked of a passkey is kept until it answers. */
const CHALLENGE = "passkey-asked";

const made = new WeakMap<D1Database, Auth>();
/** The one the Worker built where it started, which every call of that Worker uses. */
let started: Auth | undefined;
function authOf(env: Env): Auth {
  if (started) return started;
  const auth = made.get(env.DB) ?? make(env);
  made.set(env.DB, auth);
  return auth;
}
/** Builds Better Auth where the Worker starts, and not in its first call: building it costs more
 * CPU than the free plan allows a call, and starting up has a second of its own. Asks the database
 * nothing. */
export async function start(env: Env): Promise<void> {
  const auth = make(env);
  await auth.$context;
  await rehearsed(env);
  started = auth;
}

/** A database that holds nothing and is asked nothing of: every statement finds no row. */
const EMPTY = { success: true, results: [], meta: { changes: 0 } };
const nothing = (): D1PreparedStatement =>
  ({
    bind: nothing,
    first: () => Promise.resolve(null),
    run: () => Promise.resolve(EMPTY),
    all: () => Promise.resolve(EMPTY),
    raw: () => Promise.resolve([]),
  }) as unknown as D1PreparedStatement;
const NOWHERE = {
  prepare: nothing,
  batch: (list: unknown[]) => Promise.resolve(list.map(() => EMPTY)),
} as unknown as D1Database;
/** Asks a Better Auth that has no database who comes with a session and with a credential, once,
 * where the Worker starts: what a first asking costs beyond the usual is paid there. It finds
 * nobody, and nothing is kept of it. */
async function rehearsed(env: Env): Promise<void> {
  const auth = make({ ...env, DB: NOWHERE });
  const { authCookies, secret } = await auth.$context;
  const token = "rehearsal";
  const signature = await createHMAC("SHA-256", "base64").sign(secret, token);
  const cookie = `${authCookies.sessionToken.name}=${encodeURIComponent(`${token}.${signature}`)}`;
  await auth.api.getSession({ headers: new Headers({ cookie }) });
  await auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}.${signature}` }),
  });
  await auth.api.verifyApiKey({ body: { key: token.repeat(5) } });
}
type Auth = ReturnType<typeof make>;
/** Asks Better Auth. Where the database failed while it was asked, the call fails as that, whatever
 * Better Auth made of it. */
async function tried<T>(env: Env, work: (auth: Auth) => Promise<T>): Promise<T> {
  const call = { failed: false };
  let done: T;
  try {
    done = await calling.run(call, () => work(authOf(env)));
  } catch (e) {
    if (call.failed) throw new Fault("the database failed", { cause: e });
    throw e;
  }
  if (call.failed) throw new Fault("the database failed");
  return done;
}

const OVER = "这次验证已经过期，请再试一次";
const NOT_YOURS = "这个通行密钥不是给你的";
const DONE = "已经设置过了";
const KNOWN = "这个通行密钥已经登记过了";
/** What Better Auth turned away, said as the Worker says it. */
async function asked<T>(work: Promise<T>, status: Refusal["status"], why: string): Promise<T> {
  try {
    return await work;
  } catch (e) {
    // What went wrong on this side is no fault of the caller's, and is not said as one.
    if (!(e instanceof APIError) || e.statusCode >= 500) throw e;
    // What was asked of the passkey is answered once, and within a few minutes.
    if (e.body?.code === "CHALLENGE_NOT_FOUND") throw new Refusal(400, OVER);
    const ours = e.statusCode === 409 || e.statusCode === 403 ? e.statusCode : null;
    throw new Refusal(ours ?? status, ours !== null && e.message ? e.message : why);
  }
}
/** The cookies an answer of Better Auth sets, for the answer of the route that asked it. */
const cookiesOf = (headers: Headers): string[] => headers.getSetCookie();

export interface Held {
  id: string;
  name: string;
  role: "owner" | "viewer" | "engine";
}
/** Whose session comes with these headers, as a cookie or in `Authorization`; null for nobody's.
 * `fresh`: by the database as it stands now, whatever the browser holds of the session; so it is
 * asked for whatever changes something. With it, what Better Auth has the browser keep of the
 * session from here on, for the answer. */
export async function holder(
  env: Env,
  headers: Headers,
  fresh: boolean,
): Promise<{ held: Held | null; cookies: string[] }> {
  const query = fresh ? { disableCookieCache: true } : {};
  const { headers: set, response: found } = await tried(env, (auth) =>
    auth.api.getSession({ headers, query, returnHeaders: true }),
  );
  const cookies = cookiesOf(set);
  if (!found || found.user.state !== "active") return { held: null, cookies };
  const { id, name, role } = found.user;
  return { held: { id, name, role: role as Held["role"] }, cookies };
}

/** Whose credential this is: an agent's id, or `engine`; null when it is nobody's. */
export async function keyHolder(env: Env, key: string): Promise<string | null> {
  const checked = await tried(env, (auth) => auth.api.verifyApiKey({ body: { key } }));
  return checked.valid && checked.key ? checked.key.referenceId : null;
}
/** A credential for an agent, said once and kept as its hash. */
export async function giveKey(env: Env, agent: string, name: string): Promise<string> {
  const made = await tried(env, (auth) => auth.api.createApiKey({ body: { userId: agent, name } }));
  return made.key;
}

/** The engine, showing its credential, is given a session for a day, after which it shows it again.
 * One it had before stands until its day is over: while one engine takes over from another, both
 * are heard. What it is given is the session with Better Auth's signature, as a cookie carries it.
 * Null when the credential is not the engine's. */
export async function engineSession(env: Env, key: string): Promise<string | null> {
  const whose = await keyHolder(env, key);
  if (whose !== "engine") return null;
  const { internalAdapter, secret } = await authOf(env).$context;
  const forADay = true;
  const session = await tried(env, () => internalAdapter.createSession("engine", forADay));
  const signature = await createHMAC("SHA-256", "base64").sign(secret, session.token);
  return `${session.token}.${signature}`;
}

/** What comes with a call, without whose session it is: a passkey is asked and answered for whom the
 * route let in, whoever is signed in where it happens. Of the cookies only what was asked of the
 * passkey is passed on, by its name as Better Auth reads one; whatever else there is, is not. */
async function unsigned(env: Env, headers: Headers): Promise<Headers> {
  const context = await authOf(env).$context;
  const asked = context.createAuthCookie(CHALLENGE).name;
  const kept = (headers.get("cookie") ?? "").split(";").filter((cookie) => {
    const name = cookie.slice(0, Math.max(0, cookie.indexOf("="))).trim();
    return name === asked;
  });
  const out = new Headers(headers);
  out.delete("authorization");
  out.delete("cookie");
  out.delete(LET_IN);
  const [first] = kept;
  // One, as a browser sends it. More than one of the name is nobody's doing but a forger's.
  if (first !== undefined && kept.length === 1) out.set("cookie", first.trim());
  return out;
}

/** What a passkey is asked to sign in with. */
export async function askSignIn(env: Env, headers: Headers) {
  const sent = await unsigned(env, headers);
  const { headers: set, response } = await tried(env, (auth) =>
    auth.api.generatePasskeyAuthenticationOptions({ headers: sent, returnHeaders: true }),
  );
  return { challenge: response.challenge, cookies: cookiesOf(set) };
}
/** Signs in with what the passkey answered. The cookies hold the session. */
export async function signIn(env: Env, headers: Headers, a: Assertion): Promise<string[]> {
  const response = {
    ...{ id: a.credentialId, rawId: a.credentialId, type: "public-key" as const },
    clientExtensionResults: {},
    response: {
      authenticatorData: a.authenticatorData,
      clientDataJSON: a.clientDataJson,
      signature: a.signature,
    },
  };
  const sent = await unsigned(env, headers);
  const verify = tried(env, (auth) =>
    auth.api.verifyPasskeyAuthentication({
      body: { response },
      headers: sent,
      returnHeaders: true,
    }),
  );
  const { headers: set } = await asked(verify, 401, "没有认出这个通行密钥");
  return cookiesOf(set);
}
/** Ends the session these headers come with. That it is over is looked at, not taken on trust:
 * Better Auth answers a sign-out it could not store like one it could. */
export async function signOut(env: Env, headers: Headers): Promise<string[]> {
  const { headers: set } = await tried(env, (auth) =>
    auth.api.signOut({ headers, returnHeaders: true }),
  );
  const still = await holder(env, headers, true);
  if (still.held !== null) throw new Fault("the session did not end");
  return cookiesOf(set);
}

/** What a new passkey is made with, for one the route has let in. */
export async function askPasskey(env: Env, headers: Headers, who: Joining) {
  const sent = await unsigned(env, headers);
  const { headers: set, response } = await tried(env, (auth) =>
    auth.api.generatePasskeyRegistrationOptions({
      query: { context: JSON.stringify(who) },
      headers: sent,
      returnHeaders: true,
    }),
  );
  return { options: response, cookies: cookiesOf(set) };
}
/** What a new passkey answers with, as far as its shape goes: what Better Auth reads of it after it
 * has let somebody in must not fail then. */
const Made = z.looseObject({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal("public-key"),
  response: z.looseObject({
    clientDataJSON: z.string().min(1),
    attestationObject: z.string().min(1),
    transports: z.array(z.string().max(32)).max(16).optional(),
  }),
});
/** Stores the passkey that was made, if it was asked for `who`, and signs its holder in. */
export async function addPasskey(
  env: Env,
  headers: Headers,
  answer: unknown,
  who: Joining,
): Promise<string[]> {
  const made = Made.safeParse(answer);
  if (!made.success) throw new Refusal(400, "看不懂这个通行密钥的回应");
  const response = made.data;
  const sent = await unsigned(env, headers);
  sent.set(LET_IN, encodeURIComponent(JSON.stringify(who)));
  const verify = tried(env, (auth) =>
    auth.api.verifyPasskeyRegistration({
      body: { response, createSession: true },
      headers: sent,
      returnHeaders: true,
    }),
  );
  const { headers: set, response: stored } = await asked(verify, 400, "通行密钥没有通过验证");
  if (who.as === "owner") await first(env, who, stored.credentialID, set);
  return cookiesOf(set);
}

/** The setup makes one passkey. Of two answered at the same moment both are stored, for Better Auth
 * stores each by itself; then the later one takes itself away again, in one statement, and with it
 * the session it was given. By the name Better Auth stored it under, not by what the caller sent. */
async function first(env: Env, who: Joining, credential: string, set: Headers): Promise<void> {
  const { passkey } = schema;
  const earlier = sql`(SELECT MIN(rowid) FROM ${passkey} WHERE userId = ${who.id})`;
  const late = await dbOf(env).run(
    sql`DELETE FROM ${passkey}
        WHERE userId = ${who.id} AND credentialID = ${credential} AND rowid > ${earlier}`,
  );
  if (!late.meta.changes) return;
  const given = cookiesOf(set).map((cookie) => cookie.split(";")[0]);
  await signOut(env, new Headers({ cookie: given.join("; ") }));
  throw new Refusal(409, DONE);
}
