// What the pending list shows for each row the server sends, malformed rows included.
import { describe, expect, test } from "vite-plus/test";
import { pendingRow } from "@/lib/pending-row";
import { codeOf, items } from "./vectors";

const [open] = items;

describe("a row of the pending list", () => {
  test("shows its number first, what it does, its strategy and its short code", () => {
    expect(pendingRow(open)).toEqual({
      text: "SmaStrike-001 开仓 卖出 12 张 BTC-USD-261218-92000-P @ 0.0155",
      index: "#8",
      strategy: "SmaStrike-001",
      what: "开仓 卖出 12 张 BTC-USD-261218-92000-P @ 0.0155",
      code: codeOf(open.id),
    });
  });

  test.each([
    ["an id that is not 64 hex characters", { ...open, id: "not-an-id" }],
    ["an upper-case id", { ...open, id: open.id.toUpperCase() }],
    ["no nonce", { ...open, body: { ...open.body, nonce: undefined } }],
    ["a nonce that is not a number", { ...open, body: { ...open.body, nonce: "7" } }],
    ["a fractional nonce", { ...open, body: { ...open.body, nonce: 7.5 } }],
  ])("with %s shows no number or code and still names the item", (_, item) => {
    expect(pendingRow(item)).toEqual({ ...pendingRow(open), index: null, code: null });
  });

  test("with no action still shows its strategy, and the rows after it are unaffected", () => {
    const rows = [{ ...open, body: { ...open.body, action: null } }, open].map((r) =>
      pendingRow(r),
    );
    expect(rows).toEqual([
      {
        text: "SmaStrike-001",
        index: "#8",
        strategy: "SmaStrike-001",
        what: "SmaStrike-001",
        code: codeOf(open.id),
      },
      pendingRow(open),
    ]);
  });
});
