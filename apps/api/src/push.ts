// The owner's phones, and what is pushed to them: https://webkit.org/blog/16535/meet-declarative-web-push/
import { buildPushPayload } from "@block65/webcrypto-web-push";
import { secretHash } from "@sunshine/shared/bytes";
import { initial } from "@sunshine/shared/machine";
import type { Message } from "@sunshine/shared/records";
import type { Phones } from "@sunshine/shared/views";
import { z } from "zod";
import { iso, Refusal, type Env } from "./env.ts";
import { isQuiet, messageOf, titleOf, type Said } from "./messages.ts";
import { toDo } from "./reads.ts";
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
  public_key: key(87),
  private_key: key(43),
});

export const list = async (env: Env): Promise<Phones> =>
  (
    await env.DB.prepare("SELECT hash FROM phones WHERE state = 'on'").all<{ hash: string }>()
  ).results.map((p) => p.hash);

export async function turnOn(env: Env, given: unknown): Promise<void> {
  const p = Phone.safeParse(given);
  if (!p.success) throw new Refusal(400, "看不懂这台设备的推送地址");
  const { endpoint, p256dh, auth, public_key, private_key } = p.data;
  // Never to an address the caller chooses: only ever to Apple.
  if (new URL(endpoint).origin !== APPLE) throw new Refusal(400, "只能推送到苹果的设备");
  const hash = await secretHash(endpoint);
  const { results } = await env.DB.prepare(
    `SELECT id FROM (SELECT id, hash, ROW_NUMBER() OVER (ORDER BY created_at DESC) n FROM phones WHERE state = 'on')
     WHERE hash = ? OR n >= ?`,
  )
    .bind(hash, MOST_PHONES)
    .all<{ id: string }>();
  for (const { id } of results) await move(env.DB, "phone", id, "TURNED_OFF");
  await env.DB.prepare("INSERT INTO phones VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(
      ...[crypto.randomUUID(), hash, endpoint, p256dh, auth],
      ...[public_key, private_key, initial("phone"), iso()],
    )
    .run();
}

export async function turnOff(env: Env, hash: unknown): Promise<void> {
  const id = await env.DB.prepare("SELECT id FROM phones WHERE hash = ? AND state = 'on'")
    .bind(String(hash))
    .first<string>("id");
  if (id !== null) await move(env.DB, "phone", id, "TURNED_OFF");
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
  public_key: string;
  private_key: string;
}

/** Sends the oldest push that is due. */
export async function push(env: Env): Promise<void> {
  const db = env.DB;
  const p = await db
    .prepare(
      `SELECT p.seq, p.id, p.state, p.tries, n.text, n.message, n.count, f.id phone, f.state = 'on' takes,
         f.endpoint, f.p256dh, f.auth, f.public_key, f.private_key
       FROM pushes p JOIN notices n ON n.id = p.notice JOIN phones f ON f.id = p.phone
       WHERE p.state IN ('waiting', 'sending') AND p.due <= ? ORDER BY p.seq LIMIT 1`,
    )
    .bind(iso())
    .first<Due>();
  if (p === null) return;
  if (!p.takes) {
    await move(db, "push", p.id, "NO_PHONE");
    return;
  }
  const failed = async () => {
    const tries = p.tries + 1;
    await move(db, "push", p.id, "ERROR", {
      guards: { tries_left: tries < TRIES },
      and: db
        .prepare("UPDATE pushes SET tries = ?, due = ? WHERE seq = ? AND changes() > 0")
        .bind(tries, iso(Date.now() + 5000 * 4 ** p.tries), p.seq),
    });
  };
  if (p.state === "sending") return failed();
  const mine = await move(db, "push", p.id, "TAKEN", {
    and: db
      .prepare("UPDATE pushes SET due = ? WHERE seq = ? AND changes() > 0")
      .bind(iso(Date.now() + LEASE_MS), p.seq),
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
    const waits = await toDo(env.DB);
    const { headers: made, body } = await buildPushPayload(
      {
        data: JSON.stringify(shown(messageOf(p), p.count, env.ORIGIN, waits)),
        options: { ttl: KEPT_SECONDS, urgency: "high" },
      },
      { endpoint: p.endpoint, expirationTime: null, keys: { p256dh: p.p256dh, auth: p.auth } },
      { subject: env.ORIGIN, publicKey: p.public_key, privateKey: p.private_key },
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
