import { iso, type Env } from "./env.ts";
import { move } from "./state.ts";

const TRIES = 6;
/** Longer than a message can take; one still on its way then was lost with the call that sent it. */
const LEASE_MS = 60_000;
const DUE = "state IN ('pending', 'retrying', 'sending') AND due <= ?";

interface Due {
  seq: number;
  id: string;
  text: string;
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
        `SELECT seq, id, text, state, count, tries,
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
      if (await send(env, (n.count > 1 ? `（${n.count} 次）` : "") + n.text))
        await move(db, "notice", n.id, "ACCEPTED");
      else await failed();
      return;
    }
  }
}

async function send(env: Env, text: string): Promise<boolean> {
  try {
    const r = await fetch(`${env.TELEGRAM_URL}/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT, text }),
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
