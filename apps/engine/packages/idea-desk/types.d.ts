// Of idea-desk (agent), written from its manifest.json. Do not submit this file.
import type { EndedOrder, Told } from "sunshine";

declare module "sunshine" {
  interface Owned {
    capital: 0.01 | 0.02 | 0.05 | 0.1;
    budget: 0.0005 | 0.001 | 0.002;
    perDay: number;
  }
  interface Granted {
    okx: {
      readMarket(input: {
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
    idea: Told;
    value: {};
    set: { changed: (keyof Owned)[] };
    orderEnded: { order: EndedOrder };
  }
  interface Timed {
    value: {};
  }
}
