import type { Message } from "@sunshine/shared/records";
import { iso, type Env } from "./env.ts";
import { move } from "./state.ts";

const TRIES = 6;
/** Longer than a message can take; one still on its way then was lost with the call that sent it. */
const LEASE_MS = 60_000;
const DUE = "state IN ('pending', 'retrying', 'sending') AND due <= ?";

/** How a message is stored. */
export interface Said {
  text: string;
  message: string | null;
}
/** From before messages had parts, one is a text with an address at its end. */
export function messageOf({ text, message }: Said): Message {
  if (message !== null) return JSON.parse(message) as Message;
  const [, what = text, path] = /^(.*?)\s*https?:\/\/[^/\s]+(\/\S*)$/s.exec(text) ?? [];
  const open = path === undefined ? null : { label: "去看", path };
  return { tone: "note", what, of: "", lines: [], quote: null, open };
}

const MARK = { sign: "✍️", review: "📝", good: "✅", bad: "⚠️", says: "💬", note: "ℹ️" };
/** What nobody has to act on comes without a sound. */
const QUIET: Message["tone"][] = ["good", "note"];
/** Telegram folds a longer quotation until it is pressed. */
const LONG = 160;
const safe = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A message as Telegram takes it: https://core.telegram.org/bots/api#sendmessage */
export function formatted(m: Message, count: number, origin: string): object {
  const title = [m.of, m.what].filter(Boolean).join(" ") + (count > 1 ? `（${count} 次）` : "");
  const text = [`${MARK[m.tone]} <b>${safe(title)}</b>`, ...m.lines.map(safe)];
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
    disable_notification: QUIET.includes(m.tone),
    link_preview_options: { is_disabled: true },
    ...(m.open && {
      reply_markup: { inline_keyboard: [[{ text: m.open.label, url: origin + m.open.path }]] },
    }),
  };
}

interface Due extends Said {
  seq: number;
  id: string;
  state: string;
  count: number;
  tries: number;
  later: number | null;
  over: number;
}

/** Asks whether `tell` has anything to do. */
export const anyDue = (db: D1Database): D1PreparedStatement =>
  db.prepare(`SELECT 1 FROM notices WHERE ${DUE} LIMIT 1`).bind(iso());

/**
 * Sends the owner the oldest message that is due. One at a time: Telegram takes about one a second
 * for a chat, and a call may ask D1 fifty things on the free plan. The rest wait for the next call.
 */
export async function tell(env: Env): Promise<void> {
  const db = env.DB;
  for (let i = 0; i < 3; i++) {
    const n = await db
      .prepare(
        `SELECT seq, id, text, message, state, count, tries,
           (SELECT MIN(seq) FROM notices x WHERE x.state = 'pending' AND x.about = n.about AND x.seq > n.seq) later,
           about = 'engine_link' AND (SELECT state FROM engine_link WHERE id = 'engine') = 'online'
             AND id LIKE 'gone-%' over
         FROM notices n WHERE ${DUE} ORDER BY seq LIMIT 1`,
      )
      .bind(iso())
      .first<Due>();
    if (n === null) return;
    const failed = () => {
      const tries = n.tries + 1;
      const wait = Math.min(600, 5 * 4 ** n.tries) * 1000;
      return move(db, "notice", n.id, "ERROR", {
        guards: { tries_left: tries < TRIES },
        and: db
          .prepare("UPDATE notices SET tries = ?, due = ? WHERE seq = ? AND changes() > 0")
          .bind(tries, iso(Date.now() + wait), n.seq),
      });
    };
    if (n.state === "sending") {
      await failed();
    } else if (n.state === "pending" && n.over) {
      await move(db, "notice", n.id, "OVER");
    } else if (n.state === "pending" && n.later !== null) {
      await move(db, "notice", n.id, "REPEATED", {
        and: db
          .prepare("UPDATE notices SET count = count + ? WHERE seq = ? AND changes() > 0")
          .bind(n.count, n.later),
      });
    } else {
      const mine = await move(db, "notice", n.id, "TAKEN", {
        and: db
          .prepare("UPDATE notices SET due = ? WHERE seq = ? AND changes() > 0")
          .bind(iso(Date.now() + LEASE_MS), n.seq),
      });
      if (mine === null) return;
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
