// Where the engine's line ends. It holds no data: it passes on that there is something for the engine
// to fetch, so the engine need not ask every second, and moves the machine that says whether the
// engine is on its line (engineLine), which is how the frontend knows that the engine is there.
import { DurableObject } from "cloudflare:workers";
import { LINE } from "@sunshine/shared/link";
import { step } from "@sunshine/shared/machine";
import { eq } from "drizzle-orm";
import { dbOf } from "./db.ts";
import { iso, type Env } from "./env.ts";
import { engineLine, engineLink } from "./schema.ts";
import { BEAT_MS, move, sweep } from "./state.ts";
import { tell } from "./tell.ts";

/** How often it looks whether its lines still give a sign of life. */
const LOOK_MS = 60_000;

/** The codes one may close with; any other is answered without one. */
const SAYABLE = (code: number): boolean =>
  code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code);

export class Hub extends DurableObject<Env> {
  /** What is on its way to the database. A line can be taken or end while one of these waits for it,
   * so each waits for the one before and looks at the lines itself, as they are then. */
  #turn: Promise<unknown> = Promise.resolve();
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#turn.then(work, work);
    this.#turn = done.catch(() => {});
    return done;
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("a WebSocket is expected", { status: 426 });
    const pair = new WebSocketPair();
    // Answered without waking this object, which sleeps while nobody says anything.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(LINE.ping, LINE.pong));
    this.ctx.acceptWebSocket(pair[1]);
    // Until its first sign of life, a line is as old as this.
    pair[1].serializeAttachment({ since: Date.now() });
    await this.#inTurn(() => this.#opened());
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** A line is there: written down as open, and the engine as there. */
  async #opened(): Promise<void> {
    await this.#move("OPENED");
    const db = dbOf(this.env);
    const link = await db.select({ state: engineLink.state }).from(engineLink);
    if (link[0]?.state === "offline") await move(db, "engineLink", "engine", "HEARTBEAT");
  }

  /** Moves the machine and does what the move asks for. What it asks to be done once the move is
   * written down is left for after the turn: sending a message waits for Telegram, and a line that is
   * asked for meanwhile would wait with it. */
  async #move(event: string): Promise<void> {
    const db = dbOf(this.env);
    const line = await db.select({ state: engineLine.state }).from(engineLine);
    const before = line[0]?.state;
    const effects = before === undefined ? null : step("engineLine", before, event)?.effects;
    if (effects == null || (await move(db, "engineLine", "engine", event)) === null) return;
    if (effects.includes("noteSeen"))
      await db.update(engineLink).set({ lastSeen: iso() }).where(eq(engineLink.id, "engine"));
    if (effects.includes("watchLine")) await this.ctx.storage.setAlarm(Date.now() + LOOK_MS);
    if (effects.includes("settleLater"))
      await this.ctx.storage.setAlarm(Date.now() + BEAT_MS + 1000);
    // Whether the engine is gone is settled and the owner told now, not when somebody next looks.
    if (effects.includes("settle")) {
      await sweep(db);
      this.ctx.waitUntil(
        tell(this.env).catch((e: unknown) => console.error("the owner was not told", e)),
      );
    }
  }

  override async alarm(): Promise<void> {
    await this.look();
  }

  /** What the alarm is for, and the frontend's own look. While a line lives: that it does, written
   * down as it is, which reads two rows. With none: the engine is taken for gone as its machine says,
   * at once after a silent line and after its time when the last one was closed. A line taken while
   * this waited its turn is seen: the lines are looked at here, not before. */
  look(): Promise<void> {
    return this.#inTurn(async () => {
      if (this.check(Date.now()) > 0) {
        // Written down as it is, should it ever stand otherwise.
        await this.#opened();
        await this.ctx.storage.setAlarm(Date.now() + LOOK_MS);
        return;
      }
      await this.#move("SILENT");
      await this.#move("SETTLED");
    });
  }

  /** Says a word to every engine on the line. How many heard it. */
  say(word: string): number {
    let told = 0;
    for (const ws of this.ctx.getWebSockets())
      try {
        ws.send(word);
        told += 1;
      } catch {
        // Gone just now: it asks by itself again.
      }
    return told;
  }

  /** Ends the lines that give no sign of life any more. How many are left. */
  check(at: number): number {
    let alive = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const answered = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
      const { since } = (ws.deserializeAttachment() ?? { since: 0 }) as { since: number };
      if (at - (answered ?? since) <= LINE.silentMs) alive += 1;
      else
        try {
          ws.close(1011, "no sign of life");
        } catch {
          // Ended already.
        }
    }
    return alive;
  }

  /** A line ended. While another is open nothing has changed. */
  #ended(gone: WebSocket): Promise<void> {
    return this.#inTurn(async () => {
      if (!this.ctx.getWebSockets().some((ws) => ws !== gone)) await this.#move("ENDED");
    });
  }

  override webSocketMessage(): void {
    // The engine says nothing here but its sign of life, which is answered before this is reached.
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      if (SAYABLE(code)) ws.close(code, reason);
      else ws.close();
    } catch {
      // Closed from here before, as one that gave no sign of life.
    }
    await this.#ended(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.#ended(ws);
  }
}
