// The signer's own Telegram bot (#39 B7). It sends the digest, confirmations and alerts, and
// reads back only two buttons: undo an approval, or end its hold now. Sending is off the order
// path: one queue, a bounded timeout per call, no retry; a failure is logged and dropped.
// Taps arrive by long polling, so the signer still listens on no port.
import type { Alerts } from "./ports.ts";
import { ALERT, BUTTONS, moreRefused, wrongSender } from "./zh.ts";

/** One Bot API call; resolves to its `result` or throws. */
export type Transport = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
) => Promise<unknown>;

export function httpsTransport(token: string): Transport {
  return async (method, params, timeoutMs) => {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await response.json()) as { ok: boolean; result?: unknown; description?: string };
    // The URL holds the token: never put it in an error.
    if (!json.ok) throw new Error(`telegram ${method}: ${json.description ?? response.status}`);
    return json.result;
  };
}

export interface Tap {
  kind: "undo" | "now";
  /** The id (64 hex digits) of the item, registration or key request the button belongs to. */
  id: string;
  callbackId: string;
}

export interface BotOptions {
  transport: Transport;
  chatId: string;
  /** Without it no tap counts. */
  userId: string | null;
  now: () => Date;
  log?: (line: string) => void;
  sendTimeoutMs?: number;
  pollSeconds?: number;
}

const COLLAPSE_MS = 60_000;
const STRANGER_MS = 60 * 60_000;
/** Refusal lines sent per minute; past it they are counted and summed up in one line. */
export const REFUSALS_PER_MINUTE = 5;
/** Queued calls beyond which plain lines are dropped; buttons and their edits never are. */
export const MAX_QUEUE = 200;

// callback_data holds at most 64 bytes: the full id as base64url (43 characters) fits.
const toData = (kind: "u" | "p", id: string) =>
  `${kind}:${Buffer.from(id, "hex").toString("base64url")}`;

function fromData(data: unknown): Pick<Tap, "kind" | "id"> | null {
  if (typeof data !== "string" || !/^[up]:[A-Za-z0-9_-]{43}$/.test(data)) return null;
  const id = Buffer.from(data.slice(2), "base64url").toString("hex");
  return id.length === 64 ? { kind: data[0] === "u" ? "undo" : "now", id } : null;
}

export class Bot implements Alerts {
  private queue: Promise<void> = Promise.resolve();
  /** The message with buttons for each id, to edit to its outcome. */
  private readonly messages = new Map<string, number>();
  /** Ids whose message with buttons is sent or queued and not yet settled. */
  private readonly open = new Set<string>();
  private readonly lastAlert = new Map<string, number>();
  private readonly lastStranger = new Map<string, number>();
  private offset = 0;
  private taps: Tap[] = [];
  private pending = 0;
  private refusals = { since: 0, sent: 0, held: 0 };
  private readonly opts: Required<Omit<BotOptions, "userId">> & { userId: string | null };

  constructor(opts: BotOptions) {
    this.opts = {
      log: (line) => console.error(line),
      sendTimeoutMs: 5000,
      pollSeconds: 25,
      ...opts,
    };
  }

  /** A plain message; dropped, and logged, if the queue is full. */
  send(text: string): void {
    this.enqueue(
      "sendMessage",
      async () => {
        await this.call("sendMessage", { chat_id: this.opts.chatId, text });
      },
      true,
    );
  }

  /**
   * A line about a refused record. A flood of bad records must not flood the chat: past
   * REFUSALS_PER_MINUTE in a minute they are only counted, and one line says how many.
   */
  refused(text: string): void {
    this.flush();
    if (this.refusals.sent < REFUSALS_PER_MINUTE) {
      this.refusals.sent += 1;
      this.send(text);
    } else {
      this.refusals.held += 1;
    }
  }

  /** Ends a minute of refusal lines that is over: the count of the ones not sent, if any. */
  flush(): void {
    const now = this.opts.now().getTime();
    if (now - this.refusals.since < COLLAPSE_MS) return;
    if (this.refusals.held > 0) this.send(moreRefused(this.refusals.held));
    this.refusals = { since: now, sent: 0, held: 0 };
  }

  /** A message with the two buttons for `id`, kept to be edited to its outcome. */
  confirm(id: string, text: string, labels: { undo: string; now: string } = BUTTONS): void {
    this.open.add(id);
    this.enqueue("sendMessage", async () => {
      const reply_markup = {
        inline_keyboard: [
          [
            { text: labels.undo, callback_data: toData("u", id) },
            { text: labels.now, callback_data: toData("p", id) },
          ],
        ],
      };
      const sent = (await this.call("sendMessage", {
        chat_id: this.opts.chatId,
        text,
        reply_markup,
      })) as { message_id?: unknown } | null;
      if (typeof sent?.message_id === "number") this.messages.set(id, sent.message_id);
    });
  }

  /** Whether `id` has a message with buttons from this process, not yet settled. */
  confirmed(id: string): boolean {
    return this.open.has(id);
  }

  /**
   * Edits the message with buttons for `id` to its outcome, which removes the buttons; a plain
   * message if there is none (it was never sent, or its send failed).
   */
  settle(id: string, text: string): void {
    this.open.delete(id);
    this.enqueue("editMessageText", async () => {
      const messageId = this.messages.get(id);
      this.messages.delete(id);
      if (messageId === undefined) {
        await this.call("sendMessage", { chat_id: this.opts.chatId, text });
      } else {
        await this.call("editMessageText", {
          chat_id: this.opts.chatId,
          message_id: messageId,
          text,
        });
      }
    });
  }

  answer(callbackId: string, text: string): void {
    this.enqueue("answerCallbackQuery", async () => {
      await this.call("answerCallbackQuery", { callback_query_id: callbackId, text });
    });
  }

  /** Standard error always; Telegram at most once a minute for the same text. */
  alert(message: string): void {
    this.opts.log(`ALERT ${message}`);
    const now = this.opts.now().getTime();
    const last = this.lastAlert.get(message);
    if (last !== undefined && now - last < COLLAPSE_MS) return;
    this.lastAlert.set(message, now);
    this.send(ALERT(message));
  }

  /** Resolves once everything queued so far has been sent or dropped. */
  idle(): Promise<void> {
    return this.queue;
  }

  /**
   * One long poll for button taps. Only callbacks from the configured chat and user count;
   * every other update is skipped, and a tap from anyone else is reported. Returns how many
   * taps it took in.
   */
  async poll(): Promise<number> {
    const { pollSeconds, chatId, userId } = this.opts;
    const updates = (await this.opts.transport(
      "getUpdates",
      { offset: this.offset, timeout: pollSeconds, allowed_updates: ["callback_query"] },
      (pollSeconds + 10) * 1000,
    )) as { update_id: number; callback_query?: CallbackQuery }[];
    let taken = 0;
    for (const u of updates) {
      this.offset = Math.max(this.offset, u.update_id + 1);
      const q = u.callback_query;
      if (q === undefined) continue;
      const from = idOf(q.from?.id);
      const chat = idOf(q.message?.chat?.id);
      if (chat !== chatId || userId === null || from !== userId) {
        this.stranger(`chat ${chat || "?"} user ${from || "?"}`);
        continue;
      }
      const tap = fromData(q.data);
      if (tap === null) continue;
      this.taps.push({ ...tap, callbackId: q.id });
      taken += 1;
    }
    return taken;
  }

  /** Takes the taps waiting for ids `mine` claims, oldest first; the rest stay. */
  takeTaps(mine: (id: string) => boolean): Tap[] {
    const taken = this.taps.filter((t) => mine(t.id));
    this.taps = this.taps.filter((t) => !mine(t.id));
    return taken;
  }

  private stranger(who: string): void {
    const now = this.opts.now().getTime();
    const last = this.lastStranger.get(who);
    if (last !== undefined && now - last < STRANGER_MS) return;
    this.lastStranger.set(who, now);
    this.alert(wrongSender(who));
  }

  private enqueue(what: string, job: () => Promise<void>, droppable = false): void {
    if (droppable && this.pending >= MAX_QUEUE) {
      this.opts.log(`telegram ${what} dropped: ${this.pending} calls already queued`);
      return;
    }
    this.pending += 1;
    this.queue = this.queue.then(() =>
      bounded(job(), this.opts.sendTimeoutMs)
        .catch((error: unknown) => {
          this.opts.log(
            `telegram ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          this.pending -= 1;
        }),
    );
  }

  private call(method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.opts.transport(method, params, this.opts.sendTimeoutMs);
  }
}

interface CallbackQuery {
  id: string;
  data?: unknown;
  from?: { id?: unknown };
  message?: { chat?: { id?: unknown } };
}

/** Telegram's numeric ids, as text; anything else is no id. */
const idOf = (v: unknown) => (typeof v === "number" || typeof v === "string" ? String(v) : "");

/** A transport that hangs must not hold the queue: give up after `ms`. */
function bounded(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
