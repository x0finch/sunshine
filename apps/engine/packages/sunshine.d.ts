// What a strategy is given. Its types alone: `import type { Context } from "sunshine"`.
declare module "sunshine" {
  export interface EndedOrder {
    id: string;
    state: "filled" | "unfilled" | "rejected" | "void";
    kind: "open" | "close";
    order: any;
    /** What the venue said of the fill, in words. */
    fill: string;
  }
  export interface Context {
    /** Parameters as the owner set them. */
    readonly params: Record<string, any>;
    readonly now: Date;
    /** JSON values, kept across restarts and versions. */
    memory: Record<string, any>;
    /** The strategy's own state. */
    readonly state: string;
    /** False while the owner paused opening. */
    readonly opens: boolean;
    /** Its orders that have not ended, by id. */
    readonly orders: Record<string, { state: string; kind: string; order: any }>;
    /** Follows a declared transition; false when there is none from here. */
    move(event: string): boolean;
    /** The answer to a GET, parsed: with the venue okx OKX's own, to a path a strategy may read; with
     * the venue public that of an address in the manifest's urls. */
    read(path: string, query?: Record<string, unknown>): any;
    /** What the page shows under /report/name. */
    report(values: Record<string, unknown>): void;
    /** A point of a metric that ui.json shows; the last of each hour is kept. */
    metric(name: string, value: unknown): void;
    /** A message to the owner: what became of the strategy, at most 40 characters, read after its
     * name as one line, and the details beneath. Web addresses are taken out. */
    notify(what: string, more?: string): void;
    /** A line the agent can read back with read_logs. */
    log(text: string): void;
    /** Asks for one order and returns its id; throws with why when it cannot be proposed. */
    propose(kind: "open" | "close", order: object, why: string, minutes?: number): string;
    /** Takes back a proposal that is not signed yet. */
    withdraw(id: string): void;
  }
}
