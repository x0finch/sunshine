// Where the engine's line ends. It holds no data: it passes on that there is something for the engine
// to fetch, so the engine need not ask every second, and writes down when a line is taken and when
// the last one ends, which is how the frontend knows that the engine is there.
import { DurableObject } from "cloudflare:workers";
import { LINE } from "@sunshine/shared/link";
import { iso, type Env } from "./env.ts";
import { move } from "./state.ts";

/** The codes one may close with; any other is answered without one. */
const SAYABLE = (code: number): boolean =>
  code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code);

export class Hub extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("a WebSocket is expected", { status: 426 });
    const pair = new WebSocketPair();
    // Answered without waking this object, which sleeps while nobody says anything.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(LINE.ping, LINE.pong));
    this.ctx.acceptWebSocket(pair[1]);
    // Until its first sign of life, a line is as old as this.
    pair[1].serializeAttachment({ since: Date.now() });
    const db = this.env.DB;
    await db
      .prepare("UPDATE engineLink SET linked = 1, lastSeen = ? WHERE id = 'engine'")
      .bind(iso())
      .run();
    if ((await db.prepare("SELECT state FROM engineLink").first<string>("state")) === "offline")
      await move(db, "engineLink", "engine", "HEARTBEAT");
    return new Response(null, { status: 101, webSocket: pair[0] });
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

  /** The last line ended: from now on the engine shows that it is there by calling, and has as long
   * for it as it always had. A line taken anew meanwhile leaves this as it is. */
  async #ended(gone: WebSocket): Promise<void> {
    if (this.ctx.getWebSockets().some((ws) => ws !== gone)) return;
    await this.env.DB.prepare("UPDATE engineLink SET linked = 0, lastSeen = ? WHERE id = 'engine'")
      .bind(iso())
      .run();
  }

  /** Tells every engine on the line. How many were told. */
  nudge(): number {
    let told = 0;
    for (const ws of this.ctx.getWebSockets())
      try {
        ws.send(LINE.nudge);
        told += 1;
      } catch {
        // Gone just now: it asks by itself again.
      }
    return told;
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
