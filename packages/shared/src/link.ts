// How the engine's line to the frontend is spoken: where it is asked for, the few words that go over
// it, and the times both ends keep. No data goes over it: what there is to fetch is fetched as before.
export const LINE = {
  path: "/engine/link",
  /** The frontend: there is something for you. */
  nudge: "sync",
  /** The engine: are you there; and the answer. */
  ping: "ping",
  pong: "pong",
  /** A line that answered no sign of life for this long has nobody at its other end, in
   * milliseconds. The engine gives one every 25 seconds. */
  silentMs: 60_000,
} as const;

const SHOW = "show ";
const GLANCE = "glance ";
/** The frontend: somebody looks at this strategy now, say how it stands. */
export const show = (strategy: string): string => SHOW + strategy;
/** The frontend: somebody reads a list these are on, say of each how it stands if that is another
 * than you last said. */
export const glance = (strategies: string[]): string => GLANCE + strategies.join(",");

/** What the engine makes of a word that came over its line; null for one it does not know. */
export type Heard =
  | { word: "nudge" }
  | { word: "pong" }
  | { word: "show"; strategy: string }
  | { word: "glance"; strategies: string[] };
export function heard(said: unknown): Heard | null {
  if (said === LINE.nudge) return { word: "nudge" };
  if (said === LINE.pong) return { word: "pong" };
  if (typeof said !== "string") return null;
  if (said.startsWith(SHOW)) return { word: "show", strategy: said.slice(SHOW.length) };
  if (said.startsWith(GLANCE))
    return { word: "glance", strategies: said.slice(GLANCE.length).split(",").filter(Boolean) };
  return null;
}

/** While somebody looks at a strategy the engine is asked for it again and again, and says how it
 * stands even when that is no other, so that the page sees that the strategy is still called. These
 * fit each other: asked more seldom than it says anyway, or a look would be answered with nothing. */
export const LOOKS = {
  /** How old what is stored may be before the engine is asked, and how often an open page asks. */
  askAfterMs: 55_000,
  /** How long after it last said so the engine says it again to who looks. */
  sayAnywayMs: 45_000,
} as const;
