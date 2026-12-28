// Of vol-watch (monitor), written from its manifest.json. Do not submit this file.
import type { OkxTools } from "sunshine";

declare module "sunshine" {
  interface Owned {
    alert_iv: number;
  }
  interface Granted {
    okx: Pick<OkxTools, "readMarket">;
  }
  interface Actions {
    start: {};
    look: {};
    set: { changed: (keyof Owned)[] };
  }
}
