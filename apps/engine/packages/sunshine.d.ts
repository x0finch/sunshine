/** What a strategy's code works with. What Owned, Actions and Granted hold is written from its
 * manifest.json; check_package gives it. */
declare module "sunshine" {
  /** The fields of the state that only the owner changes. */
  export interface Owned {}
  /** What comes with each action. */
  export interface Actions {}
  /** The timed actions whose times the strategy itself sets: those its manifest gives a cron. */
  export interface Timed {}
  /** The tools the owner approved, by capability: each takes and gives what types.d.ts says, which is
   * written from the capability's own schemas. A call throws when it did not work or was refused, as an
   * order that opens while the owner paused opening. */
  export interface Granted {}

  export type Action = { [K in keyof Actions]: { type: K } & Actions[K] }[keyof Actions];

  /** The one function the engine calls. It changes the state it is given; S is what the strategy
   * keeps, in values JSON has. What it did is stored whole when it returns, and none of it when it
   * throws. */
  export type Reducer<S> = (
    state: S & Readonly<Owned>,
    action: Action,
    ctx: Context,
  ) => Promise<void>;

  /** The tools the owner approved, and these five: a strategy knows the capabilities it uses and nothing
   * else of the platform. */
  export interface Context extends Granted {
    readonly now: Date;
    /** A Telegram message to the owner; `what` is read right after the strategy's name. */
    notify(what: string, more?: string): void;
    /** Of a field with history: true, the oldest first: each value as the strategy held it, a
     * number, a text or a list, at most 8 KB of JSON. */
    history(field: string, since: Date): Promise<{ at: Date; value: unknown }[]>;
    log(text: string): void;
    /** When a timed action comes from now on: a cron in UTC, again and again; a Date, once; null,
     * no more. It is stored with the rest of the call, and the same again changes nothing. */
    cron(action: keyof Timed, when: string | Date | null): void;
  }

  /** Comes with orderEnded: how the order ended. */
  export type EndedOrder = { id: string; kind: "open" | "close" } &
    /** In part counts too: `size` is what was filled, `price` what it came to on average. */
    (
      | { result: "filled"; size: string; price: string }
      /** It was at the exchange and nobody took it. */
      | { result: "unfilled" }
      /** The exchange did not take it. */
      | { result: "rejected"; reason: string }
      /** It never got there, and why: the owner rejected it, it was not signed in time, or the platform
       * took it back, as when the owner pauses opening or changes a setting. */
      | { result: "void"; why: "rejected" | "expired" | "withdrawn" }
    );
  /** Comes with an action that is for an agent. */
  export interface Told {
    from: string;
    message: Record<string, unknown>;
  }
}
