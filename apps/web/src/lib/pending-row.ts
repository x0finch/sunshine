// The pending list is the way to every approval, so one malformed row from the server must not
// break it: such a row is shown without a number or code and still links to its page, where the
// comparison refuses it.
import { describe, describeParts } from "./describe";
import { orderNo, shortCode } from "./short-code";

export interface PendingRow {
  /** What the item does, as the approval page names it. */
  text: string;
  /** `#<nonce + 1>`, the order's number in Telegram; null when the row cannot give one. */
  index: string | null;
  strategy: string;
  /** What it does without the strategy's name: the side, size, contract and price. */
  what: string;
  /** The short code Telegram shows beside the number; null when the row cannot give one. */
  code: string | null;
}

export function pendingRow(
  item: { id: string; body: Record<string, unknown> },
  name?: string,
): PendingRow {
  const nonce = item.body.nonce;
  const readable = /^[0-9a-f]{64}$/.test(item.id) && Number.isSafeInteger(nonce);
  const { strategy, doing, where } = describeParts(item.body, name);
  return {
    text: describe(item.body, name),
    index: readable ? orderNo(nonce as number) : null,
    strategy,
    what: doing === null ? strategy : where === null ? doing : `${doing} ${where}`,
    code: readable ? shortCode(item.id) : null,
  };
}
