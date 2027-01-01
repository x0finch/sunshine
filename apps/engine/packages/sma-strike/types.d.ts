// Of sma-strike (code), written from its manifest.json. Do not submit this file.
import type { EndedOrder } from "sunshine";

declare module "sunshine" {
  interface Owned {
    leverage: 0.5 | 1 | 1.5 | 2;
  }
  interface Granted {
    okx: {
      readMarket(input: {
        path: string;
        query?: { [name: string]: unknown } | null;
      }): Promise<unknown[]>;
      readAccount(input: {
        path: string;
        query?: { [name: string]: unknown } | null;
      }): Promise<unknown[]>;
      proposeOrder(input: {
        kind: "open" | "close";
        order: {
          instrument: string;
          side: "buy" | "sell";
          size: string | number;
          price: string | number;
          margin?: "cross" | "isolated";
          fill?: "partial" | "all";
        };
        why: string;
        minutes?: number;
      }): Promise<{ orderId: string }>;
      followOrder(input: { orderId: string | number }): Promise<void>;
    };
  }
  interface Actions {
    start: {};
    tick: {};
    refresh: {};
    daily: {};
    midnight: {};
    closeNow: {};
    openAgain: {};
    set: { changed: (keyof Owned)[] };
    orderEnded: { order: EndedOrder };
  }
  interface Timed {
    tick: {};
    refresh: {};
    daily: {};
    midnight: {};
  }
}
