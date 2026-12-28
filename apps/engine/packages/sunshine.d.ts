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
  ) => void | Promise<void>;

  export interface Context extends Granted {
    readonly now: Date;
    /** A Telegram message to the owner; `what` is read right after the strategy's name. */
    notify(what: string, more?: string): void;
    /** Of a field with history: true, the oldest first. */
    history(field: string, since: Date): { at: Date; value: number }[];
    log(text: string): void;
  }

  /** What a line "okx.…" of the manifest approves. Every call waits for its answer, so none needs an
   * await, and throws when it did not work. */
  export interface OkxTools {
    /** The data of OKX's answer. */
    readMarket(what: OkxQuery): unknown[];
    readAccount(what: OkxQuery): unknown[];
    /** Asks the owner for one order. */
    proposeOrder(what: {
      kind: "open" | "close";
      order: OkxOrder;
      /** What the owner reads beside it: 400 characters at most. */
      why: string;
      /** How long there is to sign it: 30 when left out. */
      minutes?: number;
    }): { orderId: string };
    /** Goes on with an order of this strategy's own, and has how it ended told once more if it has
     * ended. One that was proposed is followed until the strategy starts anew. */
    followOrder(what: { orderId: string }): void;
  }
  export interface OkxQuery {
    path: `/api/v5/${string}`;
    query?: Record<string, string | number>;
  }
  /** Beside the tools of a service that takes orders. */
  export interface Trading {
    /** False while opening is paused. */
    readonly opens: boolean;
    /** Takes back what is not signed yet. */
    withdraw(orderId: string): void;
    /** Stops this strategy from opening until the owner lets it go on. */
    pauseOpens(reason: string): void;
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
  ) => unknown;

  /** Comes with order_ended. */
  export interface EndedOrder {
    id: string;
    kind: "open" | "close";
    /** Filled in part counts as filled. */
    result: "filled" | "unfilled" | "rejected" | "void";
    order: OkxOrder;
    /** What was filled, in words. */
    fill: string;
  }
  /** Comes with an action that is for an agent. */
  export interface Told {
    from: string;
    message: Record<string, unknown>;
  }
}
