// How the engine's line to the frontend is spoken: where it is asked for, and the few words that go
// over it. No data does: what there is to fetch is fetched as before.
export const LINE = {
  path: "/engine/link",
  /** The frontend: there is something for you. */
  nudge: "sync",
  /** The engine: are you there; and the answer. */
  ping: "ping",
  pong: "pong",
} as const;
