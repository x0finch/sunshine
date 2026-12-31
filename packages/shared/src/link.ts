// How the engine's line to the frontend is spoken: where it is asked for, and the few words that go
// over it. No data does: what there is to fetch is fetched as before.
export const LINE = {
  path: "/engine/link",
  /** The frontend: there is something for you. */
  nudge: "sync",
  /** The frontend, before a strategy's name: somebody looks at it now, say how it stands. */
  show: "show ",
  /** The frontend, before the names of strategies with commas between: somebody reads a list they
   * are on, say of each how it stands if that is another than you last said. */
  glance: "glance ",
  /** The engine: are you there; and the answer. */
  ping: "ping",
  pong: "pong",
  /** A line that answered no sign of life for this long has nobody at its other end, in
   * milliseconds. The engine gives one every 25 seconds. */
  silentMs: 60_000,
} as const;
