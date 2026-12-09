// What the pending list shows for each row the server sends, malformed rows included.
import { describe, expect, test } from "vite-plus/test";
import { pendingRow } from "@/lib/pending-row";
import { codeOf, items } from "./vectors";

const [open] = items;

describe("a row of the pending list", () => {
  test("shows what the item does and #<nonce> <short code>", () => {
    expect(pendingRow(open)).toEqual({
      text: "SmaStrike-001 · open · sell 12 BTC-USD-261218-92000-P @ 0.0155",
      line: `#7 ${codeOf(open.id)}`,
    });
  });

  test.each([
    ["an id that is not 64 hex characters", { ...open, id: "not-an-id" }],
    ["an upper-case id", { ...open, id: open.id.toUpperCase() }],
    ["no nonce", { ...open, body: { ...open.body, nonce: undefined } }],
    ["a nonce that is not a number", { ...open, body: { ...open.body, nonce: "7" } }],
    ["a fractional nonce", { ...open, body: { ...open.body, nonce: 7.5 } }],
  ])("with %s shows no code and still names the item", (_, item) => {
    expect(pendingRow(item)).toEqual({ text: pendingRow(open).text, line: null });
  });

  test("with no action still shows its strategy, and the rows after it are unaffected", () => {
    const rows = [{ ...open, body: { ...open.body, action: null } }, open].map(pendingRow);
    expect(rows).toEqual([
      { text: "SmaStrike-001", line: `#7 ${codeOf(open.id)}` },
      pendingRow(open),
    ]);
  });
});
