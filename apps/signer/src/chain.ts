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
    if (!verify(receipt, key)) throw new ChainBroken(`回执 ${seq}：签名或编号不对`);
    if (seq !== expected || receipt.body.prev !== prev) {
      throw new ChainBroken(`回执 ${seq}：应为第 ${expected} 条，接在 ${prev} 之后`);
    }
    if (known !== null && seq === known.seq && receipt.id !== known.id) {
      throw new ChainBroken(`回执 ${seq}：与签名机记住的链头不同`);
    }
    prev = receipt.id;
    expected += 1;
    head = { seq, id: receipt.id };
  }
  if (known !== null && (head === null || head.seq < known.seq)) {
    throw new ChainBroken(`回执链在签名机记住的链头 ${known.seq} 之前就断了`);
  }
  return head;
}
