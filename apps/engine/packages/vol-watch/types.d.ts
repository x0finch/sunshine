// Of vol-watch (monitor), written from its manifest.json. Do not submit this file.

declare module "sunshine" {
  interface Owned {
    alertIv: number;
  }
  interface Granted {
    okx: {
      readMarket(input: {
        path: string;
        query?: { [name: string]: unknown } | null;
      }): Promise<unknown[]>;
    };
  }
  interface Actions {
    start: {};
    look: {};
    set: { changed: (keyof Owned)[] };
  }
  interface Timed {
    look: {};
  }
}
