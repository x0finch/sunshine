import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { ChainBroken, verifyChain } from "../src/chain.ts";
import {
  GENESIS,
  canonical,
  clientOrderId,
  privateKeyFromSeedHex,
  publicKeyFromHex,
  seal,
  verify,
} from "../src/codec.ts";
import { isItem, isReceipt } from "../src/schema.ts";
import type { ReceiptBody } from "../src/types.ts";

interface Vector {
  name: string;
  schema: "item.v2" | "receipt";
  body: Record<string, unknown>;
  canonical: string;
  id: string;
  signature: string;
  client_order_id?: string;
}

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/vectors/vectors.json", import.meta.url), "utf8"),
) as { test_private_key_seed: string; test_public_key: string; cases: Vector[] };
const KEY = privateKeyFromSeedHex(vectors.test_private_key_seed);
const PUBLIC = publicKeyFromHex(vectors.test_public_key);

describe("shared vectors", () => {
  it.each(vectors.cases)("$name", (c) => {
    expect(canonical(c.body)).toBe(c.canonical);
    const sealed = seal(c.body, KEY);
    expect(sealed.id).toBe(c.id);
    expect(sealed.signature).toBe(c.signature);
    expect(verify(sealed, PUBLIC)).toBe(true);
    expect(c.schema === "item.v2" ? clientOrderId(c.id) : undefined).toBe(c.client_order_id);
    const valid = c.schema === "item.v2" ? isItem(sealed) : isReceipt(sealed);
    expect(valid).toBe(true);
  });
});

describe("signatures", () => {
  it("fail after any change to the body or with another key", () => {
    const first = vectors.cases[0];
    if (first === undefined) throw new Error("no vectors");
    const sealed = seal(structuredClone(first.body), KEY);
    (sealed.body as { nonce: number }).nonce = 8;
    expect(verify(sealed, PUBLIC)).toBe(false);
    const other = publicKeyFromHex(
      "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    );
    expect(verify(seal(first.body, KEY), other)).toBe(false);
  });
});

function chain(length: number) {
  const receipts = [];
  let prev = GENESIS;
  for (let seq = 0; seq < length; seq++) {
    const body: ReceiptBody = {
      version: 1,
      type: "receipt",
      seq,
      prev,
      ts: "2026-12-08T09:00:00Z",
      status: "accepted",
      item: "a".repeat(64),
    };
    const sealed = seal(body, KEY);
    receipts.push(sealed);
    prev = sealed.id;
  }
  return receipts;
}

describe("receipt chain", () => {
  it("returns the head of an intact chain", () => {
    const r = chain(3);
    expect(verifyChain(r, PUBLIC, { seq: 1, id: r[1]!.id })).toEqual({ seq: 2, id: r[2]!.id });
    expect(verifyChain([], PUBLIC, null)).toBeNull();
  });

  it("breaks when a receipt is removed or reordered", () => {
    const r = chain(3);
    expect(() => verifyChain([r[0]!, r[2]!], PUBLIC, null)).toThrow(ChainBroken);
    expect(() => verifyChain([r[1]!, r[0]!], PUBLIC, null)).toThrow(ChainBroken);
  });

  it("breaks when the tail is cut or the chain replaced", () => {
    const r = chain(3);
    const head = { seq: 2, id: r[2]!.id };
    expect(() => verifyChain(r.slice(0, 2), PUBLIC, head)).toThrow(ChainBroken);
    expect(() => verifyChain([], PUBLIC, head)).toThrow(ChainBroken);
    const forged = seal({ ...r[2]!.body, status: "rejected" as const }, KEY);
    expect(() => verifyChain([r[0]!, r[1]!, forged], PUBLIC, head)).toThrow(ChainBroken);
  });
});
