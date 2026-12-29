/** What a strategy's code works with. What Owned, Actions and Granted hold is written from its
 * manifest.json; check_package gives it. */
declare module "sunshine" {
  /** The fields of the state that only the owner changes. */
  export interface Owned {}
  /** What comes with each action. */
  export interface Actions {}
  /** What the owner approved: okx, web. */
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

  /** The tools the owner approved, and these four: a strategy knows the capabilities it uses and nothing
   * else of the platform. */
  export interface Context extends Granted {
    readonly now: Date;
    /** A Telegram message to the owner; `what` is read right after the strategy's name. */
    notify(what: string, more?: string): void;
    /** Of a field with history: true, the oldest first. */
    history(field: string, since: Date): Promise<{ at: Date; value: number }[]>;
    log(text: string): void;
  }

  /** What the lines "okx.…" of the manifest approve, a tool each. A call throws when it did not work
   * or was refused, as an order that opens while the owner paused opening. */
  export interface OkxTools {
    /** The data of OKX's answer. */
    readMarket(what: OkxQuery): Promise<unknown[]>;
    readAccount(what: OkxQuery): Promise<unknown[]>;
    /** Asks the owner for one order. */
    proposeOrder(what: {
      kind: "open" | "close";
      order: OkxOrder;
      /** What the owner reads beside it: 400 characters at most. */
      why: string;
      /** How long there is to sign it: 30 when left out. */
      minutes?: number;
    }): Promise<{ orderId: string }>;
    /** Goes on with an order of this strategy's own, and has how it ended told once more if it has
     * ended. One that was proposed is followed until the strategy starts anew: at the action start,
     * call this for the order it still waits for. */
    followOrder(what: { orderId: string }): Promise<void>;
  }
  export interface OkxQuery {
    path: `/api/v5/${string}`;
    query?: Record<string, string | number>;
  }
  export interface OkxOrder {
    instrument: string;
    side: "buy" | "sell";
    size: string;
    price: string;
    margin?: "cross" | "isolated";
    fill?: "partial" | "all";
  }
  /** A line "web.fetch": gives the site's answer, parsed. Free: the parameters that it leaves to the
   * code. */
  export type WebTool<Free extends string = never> = (
    ...given: [Free] extends [never] ? [] : [given: Partial<Record<Free, string | number>>]
  ) => Promise<unknown>;

  /** Comes with order_ended: how the order ended. */
  export type EndedOrder = { id: string; kind: "open" | "close" } &
    /** In part counts too: `size` is what was filled, `price` what it came to on average. */
    (
      | { result: "filled"; size: string; price: string }
      /** It was at the exchange and nobody took it. */
      | { result: "unfilled" }
      /** The exchange did not take it. */
      | { result: "rejected"; reason: string }
      /** It never got there: the owner rejected it, or it was not signed in time. */
      | { result: "void" }
    );
  /** Comes with an action that is for an agent. */
  export interface Told {
    from: string;
    message: Record<string, unknown>;
  }
}
