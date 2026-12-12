import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { RETIRED, checkItem, compareDecimal } from "../src/checks.ts";
import type { CheckContext, Parent, Registration } from "../src/checks.ts";
import { bodyHash, privateKeyFromSeedHex, publicKeyFromHex, seal } from "../src/codec.ts";
import type { ItemBody } from "../src/types.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/vectors/vectors.json", import.meta.url), "utf8"),
) as { test_private_key_seed: string; test_public_key: string; cases: { body: ItemBody }[] };
const KEY = privateKeyFromSeedHex(vectors.test_private_key_seed);
const OPEN = vectors.cases[0]!.body;
// What version 1 sent: no slot and no request id.
const { slot: _slot, request_id: _request, ...V1_REST } = OPEN;
const V1_OPEN = { ...V1_REST, version: 1 } as ItemBody;
const NOW = new Date("2026-12-08T09:00:00Z");

function context(
  over: Partial<Registration> = {},
  parents: Record<string, Parent> = {},
): CheckContext {
  const reg: Registration = {
    publicKey: publicKeyFromHex(vectors.test_public_key),
    subaccount: "sma-strike",
    nextNonce: 7,
    slots: ["main-trade"],
    env: "demo",
    ...over,
  };
  return {
    now: NOW,
    registration: (s) => (s === "SmaStrike-001" ? reg : undefined),
    parent: (id) => parents[id],
    requestUsedBy: () => undefined,
  };
}

const reason = (raw: unknown, ctx = context()) => {
  const r = checkItem(raw, ctx);
  return r.ok ? "ok" : r.reason;
};

describe("checkItem", () => {
  it("accepts a valid open", () => {
    expect(reason(seal(OPEN, KEY))).toBe("ok");
  });

  it("rejects what fails the schema, the key or the registration", () => {
    expect(reason({ id: "x" })).toMatch(/^schema/);
    expect(reason(seal({ ...OPEN, strategy: "Other-1" }, KEY))).toMatch(/not registered/);
    const sealed = seal(OPEN, KEY);
    const forged = { ...sealed, body: { ...OPEN, nonce: 8 } };
    expect(reason(forged)).toMatch(/signature/);
    const other = context({
      publicKey: publicKeyFromHex(
        "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
      ),
    });
    expect(reason(seal(OPEN, KEY), other)).toMatch(/signature/);
  });

  it("refuses a version 1 item, and every item of a strategy registered by version 1", () => {
    expect(reason(seal(V1_OPEN, KEY))).toBe(RETIRED);
    expect(reason(seal(OPEN, KEY), context({ slots: null }))).toBe(RETIRED);
  });

  it("takes only a trade slot of the strategy's manifest", () => {
    expect(reason(seal({ ...OPEN, slot: "spare-trade" }, KEY))).toMatch(/not a trade slot/);
    expect(reason(seal(OPEN, KEY), context({ slots: ["spare-trade"] }))).toMatch(
      /not a trade slot/,
    );
  });

  it("rejects replays, gaps, other environments, other subaccounts and expired items", () => {
    expect(reason(seal(OPEN, KEY), context({ nextNonce: 8 }))).toMatch(/nonce 7, expected 8/);
    expect(reason(seal(OPEN, KEY), context({ nextNonce: 6 }))).toMatch(/nonce/);
    expect(reason(seal({ ...OPEN, env: "live" }, KEY))).toMatch(
      /item is for live, SmaStrike-001 is enabled for demo/,
    );
    expect(reason(seal(OPEN, KEY), context({ env: "live" }))).toMatch(
      /item is for demo, SmaStrike-001 is enabled for live/,
    );
    expect(reason(seal({ ...OPEN, subaccount: "other" }, KEY))).toMatch(/subaccount/);
    expect(reason(seal({ ...OPEN, expires_at: "2026-12-08T09:00:00Z" }, KEY))).toBe("expired");
  });

  const parentId = bodyHash(OPEN);
  const parent: Parent = {
    strategy: "SmaStrike-001",
    approved: true,
    live: true,
    waiting: false,
    filled: "12",
    side: "sell",
    instrument: "BTC-USD-261218-92000-P",
    opens: true,
    slot: "main-trade",
  };
  const withParent = (p: Partial<Parent> = {}) => context({}, { [parentId]: { ...parent, ...p } });
  const reprice: ItemBody = {
    ...OPEN,
    request_id: "req-0008",
    action: { kind: "reprice", parent: parentId, price: "0.015" },
  };
  const close = (size: string, side: "buy" | "sell" = "buy"): ItemBody => ({
    ...OPEN,
    request_id: "req-0009",
    action: {
      kind: "close",
      parent: parentId,
      order: { instrument: "BTC-USD-261218-92000-P", side, size, price: "0.02" },
    },
  });

  it("ties reprices, cancels and closes to an approved parent of the same strategy", () => {
    expect(reason(seal(reprice, KEY), withParent())).toBe("ok");
    expect(reason(seal(reprice, KEY))).toMatch(/unknown/);
    expect(reason(seal(reprice, KEY), withParent({ strategy: "Other-1" }))).toMatch(
      /another strategy/,
    );
    expect(reason(seal(reprice, KEY), withParent({ approved: false }))).toMatch(/never approved/);
    expect(reason(seal(reprice, KEY), withParent({ live: false }))).toMatch(/no live order/);
  });

  it("lets a close only reduce what the parent filled", () => {
    expect(reason(seal(close("12"), KEY), withParent({ live: false }))).toBe("ok");
    expect(reason(seal(close("12.5"), KEY), withParent())).toMatch(/exceeds/);
    expect(reason(seal(close("1", "sell"), KEY), withParent())).toMatch(/against/);
  });
});

describe("compareDecimal", () => {
  it.each([
    ["1", "1", 0],
    ["1.5", "1.25", 1],
    ["0.0155", "0.016", -1],
    ["10", "9.99", 1],
    ["12", "12.0001", -1],
  ])("%s vs %s", (a, b, want) => {
    expect(compareDecimal(a, b)).toBe(want);
  });
});
