import type { KeyObject } from "node:crypto";
import { GENESIS, verify } from "./codec.ts";
import type { Sealed } from "./codec.ts";
import type { ReceiptBody } from "./types.ts";

export interface ChainHead {
  seq: number;
  id: string;
}

export class ChainBroken extends Error {}

/**
 * Check every receipt from the first and return the last.
 *
 * `known` is the head remembered outside the item store: a chain that ends before it lost
 * its tail, and one that does not pass through it was replaced.
 */
export function verifyChain(
  receipts: Iterable<Sealed<ReceiptBody>>,
  key: KeyObject,
  known: ChainHead | null,
): ChainHead | null {
  let prev = GENESIS;
  let expected = 0;
  let head: ChainHead | null = null;
  for (const receipt of receipts) {
    const { seq } = receipt.body;
    if (!verify(receipt, key)) throw new ChainBroken(`receipt ${seq}: bad signature or id`);
    if (seq !== expected || receipt.body.prev !== prev) {
      throw new ChainBroken(`receipt ${seq}: expected seq ${expected} after ${prev}`);
    }
    if (known !== null && seq === known.seq && receipt.id !== known.id) {
      throw new ChainBroken(`receipt ${seq}: differs from the remembered head`);
    }
    prev = receipt.id;
    expected += 1;
    head = { seq, id: receipt.id };
  }
  if (known !== null && (head === null || head.seq < known.seq)) {
    throw new ChainBroken(`chain ends before the remembered head ${known.seq}`);
  }
  return head;
}
