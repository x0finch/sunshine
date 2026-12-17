// What the approval page offers a human to compare with the signer's digest. Everything is
// derived from the hash this browser recomputed from the body; the id the server sent only
// has to equal it.
import { itemHash } from "./item-hash";
import { shortCode, signerLine } from "./short-code";

export interface Comparison {
  hash: string;
  /** `#<nonce + 1> <short code>`, the digest's first line. */
  line: string;
  /** The parent's short code for a close, reprice or cancel (`原单 <code>` in the digest). */
  parent: string | null;
}

/** Null when the body does not hash to the id the server named, or cannot be read as an item:
 * then no code may be shown and nothing approved. */
export async function compare(
  body: Record<string, unknown>,
  serverId: string,
): Promise<Comparison | null> {
  const hash = await itemHash(body);
  if (hash !== serverId || !Number.isSafeInteger(body.nonce)) return null;
  const action = body.action as { kind?: unknown; parent?: unknown } | undefined;
  const parent =
    action?.kind !== "open" && typeof action?.parent === "string" ? shortCode(action.parent) : null;
  return { hash, line: signerLine(body.nonce as number, shortCode(hash)), parent };
}
