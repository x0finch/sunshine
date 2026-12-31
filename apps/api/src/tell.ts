import type { Message } from "@sunshine/shared/records";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { CHANGED, dbOf, first, type Db } from "./db.ts";
import { iso, type Env } from "./env.ts";
import { isQuiet, messageOf, titleOf, type Said } from "./messages.ts";
import { push } from "./push.ts";
import { engineLink, notices, pushes } from "./schema.ts";
import { move } from "./state.ts";

const TRIES = 6;
/** Longer than a message can take; one still on its way then was lost with the call that sent it. */
const LEASE_MS = 60_000;

const MARK = { sign: "✍️", review: "📝", good: "✅", bad: "⚠️", says: "💬", note: "ℹ️" };
/** Telegram folds a longer quotation until it is pressed. */
const LONG = 160;
const safe = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A message as Telegram takes it: https://core.telegram.org/bots/api#sendmessage */
export function formatted(m: Message, count: number, origin: string): object {
  const text = [`${MARK[m.tone]} <b>${safe(titleOf(m, count))}</b>`, ...m.lines.map(safe)];
  if (m.quote) {
    const { from, text: words } = m.quote;
    const open = words.length > LONG ? "<blockquote expandable>" : "<blockquote>";
    text.push(
      `${open}${[`<i>${safe(from)}</i>`, safe(words)].filter(Boolean).join("\n")}</blockquote>`,
    );
  }
  return {
    text: text.join("\n"),
    parse_mode: "HTML",
    disable_notification: isQuiet(m),
    link_preview_options: { is_disabled: true },
    ...(m.open && {
      reply_markup: { inline_keyboard: [[{ text: m.open.label, url: origin + m.open.path }]] },
    }),
  };
}

type Due = Said & {
  seq: number;
  id: string;
  state: string;
  count: number;
  tries: number;
  later: number | null;
  over: number;
};

/** The messages that are to be sent by now. */
const due = (now: string): SQL =>
  sql`state IN ('pending', 'retrying', 'sending') AND due <= ${now}`;
/** Asks whether `tell` has anything to do. */
export function anyDue(db: Db) {
  const now = iso();
  return db.all<{ due: number }>(
    sql`SELECT 1 due FROM ${notices} WHERE ${due(now)}
        UNION ALL SELECT 1 FROM ${pushes} WHERE state IN ('waiting', 'sending') AND due <= ${now} LIMIT 1`,
  );
}

/**
 * Sends the owner the oldest message that is due. One at a time: Telegram takes about one a second
 * for a chat, and a call may ask D1 fifty things on the free plan. The rest wait for the next call.
 * With it goes one push, first: it is what brings the owner here.
 */
export async function tell(env: Env): Promise<void> {
  const db = dbOf(env);
  for (let i = 0; i < 3; i++) {
    const n = await first<Due>(
      db,
      sql`SELECT seq, id, text, message, state, count, tries,
            (SELECT MIN(seq) FROM ${notices} x
              WHERE x.state = 'pending' AND x.about = n.about AND x.seq > n.seq) later,
            about = 'engineLink' AND (SELECT state FROM ${engineLink} WHERE id = 'engine') = 'online'
              AND id LIKE 'gone-%' over
          FROM ${notices} n WHERE ${due(iso())} ORDER BY seq LIMIT 1`,
    );
    if (n === null) return push(env);
    const also = (set: Partial<typeof notices.$inferInsert> | { count: SQL }, seq: number) =>
      db
        .update(notices)
        .set(set)
        .where(and(eq(notices.seq, seq), CHANGED));
    const failed = () => {
      const tries = n.tries + 1;
      const wait = Math.min(600, 5 * 4 ** n.tries) * 1000;
      return move(db, "notice", n.id, "ERROR", {
        guards: { triesLeft: tries < TRIES },
        and: also({ tries, due: iso(Date.now() + wait) }, n.seq),
      });
    };
    if (n.state === "sending") {
      await failed();
    } else if (n.state === "pending" && n.over) {
      await move(db, "notice", n.id, "OVER");
    } else if (n.state === "pending" && n.later !== null) {
      await move(db, "notice", n.id, "REPEATED", {
        and: also({ count: sql`count + ${n.count}` }, n.later),
      });
    } else {
      const mine = await move(db, "notice", n.id, "TAKEN", {
        and: also({ due: iso(Date.now() + LEASE_MS) }, n.seq),
      });
      if (mine === null) return;
      // After repeats this call has asked enough, and the engine makes the next within seconds.
      if (i === 0) await push(env);
      if (await send(env, formatted(messageOf(n), n.count, env.ORIGIN)))
        await move(db, "notice", n.id, "ACCEPTED");
      else await failed();
      return;
    }
  }
}

async function send(env: Env, message: object): Promise<boolean> {
  try {
    const r = await fetch(`${env.TELEGRAM_URL}/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT, ...message }),
      signal: AbortSignal.timeout(10_000),
    });
    await r.body?.cancel();
    if (!r.ok) console.log(JSON.stringify({ telegram: r.status }));
    return r.ok;
  } catch (e) {
    // The address holds the bot's token, so only the kind of failure is logged.
    console.log(JSON.stringify({ telegram: (e as Error).name }));
    return false;
  }
}
