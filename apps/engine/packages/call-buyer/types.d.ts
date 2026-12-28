// Of call-buyer (code), written from its manifest.json. Do not submit this file.
import type { EndedOrder, OkxTools, Trading } from "sunshine";

declare module "sunshine" {
  interface Owned {
    capital: 0.01 | 0.02 | 0.05 | 0.1;
    budget: 0.0005 | 0.001 | 0.002;
    buy_below: number;
    take_profit: 30 | 50 | 100;
  }
  interface Granted {
    okx: Pick<OkxTools, "readMarket" | "proposeOrder" | "followOrder"> & Trading;
  }
  interface Actions {
    start: {};
    look: {};
    close: { share: number };
    set: { changed: (keyof Owned)[] };
    order_ended: { order: EndedOrder };
  }
}
