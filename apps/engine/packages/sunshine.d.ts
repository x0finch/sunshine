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

  export interface OkxReads {
    /** The data of OKX's answer; throws when OKX says that something went wrong. */
    get(path: `/api/v5/${string}`, query?: Record<string, string | number>): unknown[];
  }
  /** Only with "trade". */
  export interface OkxTrades {
    /** False while opening is paused. */
    readonly opens: boolean;
    /** Asks the owner for one order; gives its id, or throws with why not. */
    propose(kind: "open" | "close", order: OkxOrder, why: string, minutes?: number): string;
    /** Has how that order ends told to this strategy, now if it has ended. What propose gave is
     * followed until the strategy starts anew. */
    follow(id: string): void;
    /** Takes back what is not signed yet. */
    withdraw(id: string): void;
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
  /** V: the parameters that the manifest leaves to the code. */
  export interface WebSource<V extends string = never> {
    /** The site's answer, parsed. */
    get(...query: [V] extends [never] ? [] : [query: Partial<Record<V, string | number>>]): unknown;
  }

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
