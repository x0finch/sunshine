// What the approval page offers a human for a given item: the line to compare with the
// signer's digest, or nothing (and no approval) when the body does not hash to its id.
import { describe, expect, test } from "vite-plus/test";
import { compare } from "@/lib/compare";
import { codeOf, items } from "./vectors";

const [open, reprice] = items;

describe("the approval page's line for the signer's digest", () => {
  test("an open shows #<nonce> <short code> and no parent", async () => {
    const c = await compare(open.body, open.id);
    expect(c?.line).toBe(`#8 ${codeOf(open.id)}`);
    expect(c?.parent).toBeNull();
  });

  test("a reprice shows its own line and its parent's short code", async () => {
    const c = await compare(reprice.body, reprice.id);
    expect(c?.line).toBe(`#${String(Number(reprice.body.nonce) + 1)} ${codeOf(reprice.id)}`);
    expect(c?.parent).toBe(codeOf(open.id));
  });

  test("a body changed after hashing shows no line and cannot be approved", async () => {
    const order = (open.body.action as { order: Record<string, string> }).order;
    const changed = { ...open.body, action: { kind: "open", order: { ...order, size: "120" } } };
    expect(await compare(changed, open.id)).toBeNull();
  });

  test("an id from the server that is not the body's hash shows no line", async () => {
    expect(await compare(open.body, reprice.id)).toBeNull();
  });
});
