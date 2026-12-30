// What a stack that runs for a phone starts with, so that the owner sets nothing up twice: his
// passkey on that phone, as the Worker and the engine know one, and the trade key he typed, as the
// phone locked it. Neither is a secret: the one is a public key, the other can be opened by that
// passkey alone and holds the stand-in's key, which the drills spell out. It is written by `keep.ts`
// from a stack he has set up, and holds for the name the machine had then: a passkey belongs to a name.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface Kept {
  /** The machine's name on the tailnet, which the passkey belongs to. */
  host: string;
  passkey: { id: string; publicKey: string; spki: string };
  /** The trade key by its id, which what the phone locked is bound to. */
  trade: {
    id: string;
    name: string;
    locked: { credential: string; iv: string; data: string };
  } | null;
}
export const KEPT = fileURLToPath(new URL("../phone.json", import.meta.url).href);

/** What was kept for this name; null where nothing was, or for another name. */
export function keptFor(host: string): Kept | null {
  if (!existsSync(KEPT)) return null;
  const kept = JSON.parse(readFileSync(KEPT, "utf8")) as Kept;
  return kept.host === host ? kept : null;
}
