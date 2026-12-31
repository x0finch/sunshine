export interface Env {
  DB: D1Database;
  /** Where the engine's line is kept. */
  HUB: DurableObjectNamespace<import("./hub.ts").Hub>;
  RP_ID: string;
  ORIGIN: string;
  SETUP_HASH: string;
  /** What Better Auth signs its cookies with. */
  BETTER_AUTH_SECRET: string;
  TELEGRAM_URL: string;
  TELEGRAM_CHAT: string;
  TELEGRAM_TOKEN: string;
  PUSH_URL: string;
}

export type Role = "owner" | "viewer" | "agent" | "engine" | "anyone";
export interface Caller {
  role: Role;
  id: string;
  name: string;
}
export interface App {
  Bindings: Env;
  Variables: { caller: Caller };
}

/** Said to the caller as it is. */
export class Refusal extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 413;
  constructor(status: Refusal["status"], message: string) {
    super(message);
    this.status = status;
  }
}

export const iso = (ms = Date.now()): string => new Date(ms).toISOString();
export const DAY = 86_400_000;
