// Of idea-desk (agent), written from its manifest.json. Do not submit this file.
import type { EndedOrder, OkxTools, Told, Trading } from "sunshine";

declare module "sunshine" {
  interface Owned {
    capital: 0.01 | 0.02 | 0.05 | 0.1;
    budget: 0.0005 | 0.001 | 0.002;
    per_day: number;
  }
  interface Granted {
    okx: Pick<OkxTools, "readMarket" | "proposeOrder" | "followOrder"> & Trading;
  }
  interface Actions {
    start: {};
    idea: Told;
    value: {};
    set: { changed: (keyof Owned)[] };
    order_ended: { order: EndedOrder };
  }
}
