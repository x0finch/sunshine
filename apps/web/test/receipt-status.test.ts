// Every status a signer receipt can carry is named by the one word the contract gives it, the
// refusals marked as such, and every receipt the schema allows is defined.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { isRefusal, statusWord } from "../src/lib/receipt-status";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/${path}`, import.meta.url), "utf8"));
const definition: { statuses: { id: string; label: string; refusal: boolean }[] } =
  read("receipt_statuses.json");
const schema = read("schemas/receipt.schema.json");

describe("a receipt's status", () => {
  it("defines exactly the statuses a receipt may carry", () => {
    const allowed = JSON.stringify(schema).match(/"status":\{"enum":\[([^\]]*)\]/)![1]!;
    expect(new Set(definition.statuses.map((s) => s.id))).toEqual(
      new Set(JSON.parse(`[${allowed}]`)),
    );
  });

  it.each(definition.statuses)("names $id by its contract label", (s) => {
    expect(statusWord(s.id)).toBe(s.label);
    expect(isRefusal(s.id)).toBe(s.refusal);
  });

  it("marks the human's rejection as a refusal, and an expiry as none", () => {
    expect(isRefusal("rejected_by_human")).toBe(true);
    expect(isRefusal("expired")).toBe(false);
    expect(statusWord("something_new")).toBe("something_new");
  });
});
