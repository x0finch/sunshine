// Where the engine's line ends. It holds no data and decides nothing: it passes on that there is
// something for the engine to fetch, so the engine need not ask every second.
import { DurableObject } from "cloudflare:workers";
import { LINE } from "@sunshine/shared/link";
import type { Env } from "./env.ts";

/** The codes one may close with; any other is answered without one. */
const SAYABLE = (code: number): boolean =>
  code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code);

export class Hub extends DurableObject<Env> {
  override fetch(request: Request): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("a WebSocket is expected", { status: 426 });
    const pair = new WebSocketPair();
    // Answered without waking this object, which sleeps while nobody says anything.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(LINE.ping, LINE.pong));
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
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

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    if (SAYABLE(code)) ws.close(code, reason);
    else ws.close();
  }
}
