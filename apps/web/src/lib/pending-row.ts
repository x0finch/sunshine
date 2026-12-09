// The pending list is the way to every approval, so one malformed row from the server must not
// break it: such a row is shown without a code and still links to its page, where the
// comparison refuses it.
import { describe } from "./describe";
import { shortCode, signerLine } from "./short-code";

export interface PendingRow {
  /** What the item does, as the approval page names it. */
  text: string;
  /** `#<nonce> <short code>`, or null when the row cannot give one. */
  line: string | null;
}

export function pendingRow(item: { id: string; body: Record<string, unknown> }): PendingRow {
  const nonce = item.body.nonce;
  const readable = /^[0-9a-f]{64}$/.test(item.id) && Number.isSafeInteger(nonce);
  return {
    text: describe(item.body),
    line: readable ? signerLine(nonce as number, shortCode(item.id)) : null,
  };
}
