// What a stack that runs away from the drills starts with, so that its owner sets nothing up twice:
// his passkey, as the Worker and the engine know one, and the trade key he typed, as his signer locked
// it. Neither is a secret: the one is a public key, the other can be opened by that passkey alone and
// holds the stand-in's key, which the drills spell out. It is his own, though, and belongs to the name
// the stack had: so it lies with whoever brings people to the stack, and not among the code. `keep.ts` writes it.
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Kept {
  /** The name the stack went by, which the passkey belongs to. */
  host: string;
  passkey: { id: string; publicKey: string; spki: string };
  /** The trade key by its id, which what the signer locked is bound to. */
  trade: {
    id: string;
    name: string;
    locked: { credential: string; iv: string; data: string };
  } | null;
}

/** What was kept in that file for this name; null where there is no file, or it is of another name. */
export function keptFor(file: string | null, host: string): Kept | null {
  if (file === null || !existsSync(file)) return null;
  const kept = JSON.parse(readFileSync(file, "utf8")) as Kept;
  return kept.host === host ? kept : null;
}

/** Where a stack that runs so says how to reach it, for whoever fills it, keeps it or stands before it. */
export const POINTER = join(tmpdir(), "sunshine-away.json");
export interface Running {
  dir: string;
  host: string;
  console: string;
  /** Where it answers on this machine, for both of its names, with a certificate of its own. */
  door: string;
  setupCode: string;
  /** The file what its owner set up is kept in, if he named one. */
  kept: string | null;
}
export const running = (): Running => JSON.parse(readFileSync(POINTER, "utf8")) as Running;
