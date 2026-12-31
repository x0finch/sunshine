// The owner's phones, and what is pushed to them: https://webkit.org/blog/16535/meet-declarative-web-push/
import { buildPushPayload } from "@block65/webcrypto-web-push";
import { secretHash } from "@sunshine/shared/bytes";
import { initial } from "@sunshine/shared/machine";
import type { Message } from "@sunshine/shared/records";
import type { Phones } from "@sunshine/shared/views";
import { z } from "zod";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { CHANGED, dbOf } from "./db.ts";
import { iso, Refusal, type Env } from "./env.ts";
import { isQuiet, messageOf, titleOf, type Said } from "./messages.ts";
import { toDo } from "./reads.ts";
import { notices, phones, pushes } from "./schema.ts";
import { move } from "./state.ts";

const APPLE = "https://web.push.apple.com";
const MOST_PHONES = 5;
const TRIES = 4;
/** Longer than a push can take; one still on its way then was lost with the call that sent it. */
const LEASE_MS = 60_000;
/** How long Apple keeps one for a phone that is off. News older than that is read in Telegram. */
const KEPT_SECONDS = 3600;
/** A phone shows a few lines, and Apple takes 4 KB. */
const LONGEST = 300;

const key = (characters: number) => z.base64url().length(characters);
const Phone = z.strictObject({
  endpoint: z.url().max(1000),
  p256dh: key(87),
  auth: key(22),
  publicKey: key(87),
  privateKey: key(43),
});

export async function list(env: Env): Promise<Phones> {
  const on = await dbOf(env)
    .select({ hash: phones.hash })
    .from(phones)
    .where(eq(phones.state, "on"));
  return on.map((p) => p.hash);
}

export async function turnOn(env: Env, given: unknown): Promise<void> {
  const p = Phone.safeParse(given);
  if (!p.success) throw new Refusal(400, "看不懂这台设备的推送地址");
  const { endpoint, p256dh, auth, publicKey, privateKey } = p.data;
  // Never to an address the caller chooses: only ever to Apple.
  if (new URL(endpoint).origin !== APPLE) throw new Refusal(400, "只能推送到苹果的设备");
  const hash = await secretHash(endpoint);
  const db = dbOf(env);
  // This one, if it was on already, and the oldest of too many.
  const off = await db.all<{ id: string }>(
    sql`SELECT id FROM (SELECT id, hash, ROW_NUMBER() OVER (ORDER BY createdAt DESC) n
          FROM ${phones} WHERE state = 'on')
        WHERE hash = ${hash} OR n >= ${MOST_PHONES}`,
  );
  for (const { id } of off) await move(db, "phone", id, "TURNED_OFF");
  await db.insert(phones).values({
    ...{ id: crypto.randomUUID(), hash, endpoint, p256dh, auth, publicKey, privateKey },
    ...{ state: initial("phone"), createdAt: iso() },
  });
}

export async function turnOff(env: Env, hash: unknown): Promise<void> {
  const db = dbOf(env);
  const on = await db
    .select({ id: phones.id })
    .from(phones)
    .where(and(eq(phones.hash, String(hash)), eq(phones.state, "on")));
  if (on[0]) await move(db, "phone", on[0].id, "TURNED_OFF");
}

/** A message as a phone shows it, and the number on the app's icon. Pressed, it leads to the page
 * that shows more. */
export function shown(m: Message, count: number, origin: string, waits: number): object {
  const words = m.quote ? [m.quote.from, m.quote.text].filter(Boolean).join("：") : "";
  const body = [...m.lines, words].filter(Boolean).join("\n");
  return {
    web_push: 8030,
    notification: {
      title: titleOf(m, count),
      body: body.length > LONGEST ? `${body.slice(0, LONGEST)}…` : body,
      navigate: origin + (m.open?.path ?? "/notices"),
      silent: isQuiet(m),
      app_badge: String(waits),
    },
  };
}

interface Due extends Said {
  seq: number;
  id: string;
  state: string;
  tries: number;
  count: number;
  phone: string;
  takes: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  publicKey: string;
  privateKey: string;
}

/** Sends the oldest push that is due. */
export async function push(env: Env): Promise<void> {
  const db = dbOf(env);
  // Named apart: D1 gives a row by the names of its columns, and three tables have an `id`.
  const found = await db
    .select({
      ...{ seq: pushes.seq, id: pushes.id, state: pushes.state, tries: pushes.tries },
      ...{ text: notices.text, message: notices.message, count: notices.count },
      ...{ phone: sql<string>`${phones.id}`.as("phone") },
      ...{ takes: sql<number>`${phones.state} = 'on'`.as("takes") },
      ...{ endpoint: phones.endpoint, p256dh: phones.p256dh, auth: phones.auth },
      ...{ publicKey: phones.publicKey, privateKey: phones.privateKey },
    })
    .from(pushes)
    .innerJoin(notices, eq(notices.id, pushes.notice))
    .innerJoin(phones, eq(phones.id, pushes.phone))
    .where(and(inArray(pushes.state, ["waiting", "sending"]), lte(pushes.due, iso())))
    .orderBy(pushes.seq)
    .limit(1);
  const p: Due | undefined = found[0];
  if (p === undefined) return;
  const also = (set: Partial<typeof pushes.$inferInsert>) =>
    db
      .update(pushes)
      .set(set)
      .where(and(eq(pushes.seq, p.seq), CHANGED));
  if (!p.takes) {
    await move(db, "push", p.id, "NO_PHONE");
    return;
  }
  const failed = async () => {
    const tries = p.tries + 1;
    await move(db, "push", p.id, "ERROR", {
      guards: { triesLeft: tries < TRIES },
      and: also({ tries, due: iso(Date.now() + 5000 * 4 ** p.tries) }),
    });
  };
  if (p.state === "sending") return failed();
  const mine = await move(db, "push", p.id, "TAKEN", {
    and: also({ due: iso(Date.now() + LEASE_MS) }),
  });
  if (mine === null) return;
  const status = await send(env, p);
  // What Apple answers for a phone that is no more.
  if (status === 404 || status === 410) {
    await move(db, "phone", p.phone, "GONE");
    await move(db, "push", p.id, "NO_PHONE");
  } else if (status >= 200 && status < 300) await move(db, "push", p.id, "ACCEPTED");
  else await failed();
}

/** What Apple answered; 0 when it did not. */
async function send(env: Env, p: Due): Promise<number> {
  try {
    const waits = await toDo(dbOf(env));
    const { headers: made, body } = await buildPushPayload(
      {
        data: JSON.stringify(shown(messageOf(p), p.count, env.ORIGIN, waits)),
        options: { ttl: KEPT_SECONDS, urgency: "high" },
      },
      { endpoint: p.endpoint, expirationTime: null, keys: { p256dh: p.p256dh, auth: p.auth } },
      { subject: env.ORIGIN, publicKey: p.publicKey, privateKey: p.privateKey },
    );
    // `fetch` counts for itself, and Node's refuses to be told.
    const { "content-length": _, ...headers } = made;
    const r = await fetch(env.PUSH_URL + p.endpoint.slice(APPLE.length), {
      method: "POST",
      headers,
      body: body as BodyInit,
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    const said = await r.text();
    if (!r.ok) console.log(JSON.stringify({ push: r.status, said: said.slice(0, 200) }));
    return r.status;
  } catch (e) {
    // The address alone lets one push to the phone, so only the kind of failure is logged.
    console.log(JSON.stringify({ push: (e as Error).name }));
    return 0;
  }
}
