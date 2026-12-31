// What the engine keeps at the frontend, and only there: one engine at a time, a signature an engine
// before was handed is never sent again, its key is worked out from its credential, and what an
// engine before kept on its disk comes over once and as it was.
import { expect, test } from "bun:test";
import { fromBase64Url } from "@sunshine/shared/bytes";
import { seal } from "@sunshine/shared/seal";
import { Seal } from "../src/keys/seal.ts";
import { play } from "./stage.ts";

const DONE = { ok: true };

play("an engine that another started after does nothing more, and keeps quiet", async (s) => {
  await s.trading();
  // Another engine starts: the frontend takes nothing of this one from now on.
  s.front.generation += 1;
  s.engine.runs.write("trader", "info", "接手之后的一行");
  await s.until(() => s.engine.store.generation < s.front.generation && stopped(s));
  const calls = s.front.calls;
  await Bun.sleep(2000);
  expect(s.front.calls).toBe(calls);
  expect(s.front.log).not.toContain("接手之后的一行");
});
const stopped = (s: { engine: { store: { all: (m: "order") => unknown } } }): boolean => {
  try {
    s.engine.store.all("order");
    return false;
  } catch {
    return true;
  }
};

play("a signature handed to an engine before this one is looked up, never sent", async (s) => {
  await s.trading();
  const o = await s.buy();
  const [request, assertion, sealed] = await s.signature(o);
  s.front.handBefore(request.id as string);
  s.front.requests.push({ request, assertion, sealed });
  await s.order("checking");
  expect(s.okx.sent).toHaveLength(0);
  // Not found once its signature can no longer be accepted: the owner is asked to sign again.
  s.shift += 36;
  const again = await s.order("resign");
  expect(s.okx.sent).toHaveLength(0);
  expect(await s.sign(again)).toMatchObject(DONE);
  await s.order("filled");
  expect(s.okx.sent).toHaveLength(1);
});

test("the key is the credential's own: the same for it, another for another", async () => {
  const token = "a".repeat(64);
  const one = Seal.of(token);
  expect(Seal.of(token).public).toBe(one.public);
  expect(fromBase64Url(one.public)).toHaveLength(65);
  const other = Seal.of("b".repeat(64));
  expect(other.public).not.toBe(one.public);
  const bound = new Uint8Array([1, 2, 3]);
  const sealed = await seal(one.public, { secret: "x" }, bound);
  expect(await one.open(sealed, bound)).toEqual({ secret: "x" });
  await expect(other.open(sealed, bound)).rejects.toThrow();
  // What was sealed to an engine before is sealed anew to this one's key, for the same.
  const moved = await other.moveTo(one, await seal(other.public, { secret: "y" }, bound), bound);
  expect(await one.open(moved, bound)).toEqual({ secret: "y" });
  await expect(one.open(moved, new Uint8Array([9]))).rejects.toThrow();
});

play(
  "what an engine before kept on its disk comes over once, keys and all, and is used",
  async (s) => {
    await s.trading();
    const o = await s.buy();
    await s.crash();
    s.toOldDisk();
    await s.up();
    expect(s.front.imported).toBe(true);
    // The keys it sealed open with this engine's key: the order is signed and sent.
    expect(await s.sign(await s.order("waiting"))).toMatchObject(DONE);
    await s.order("filled");
    expect((await s.order("filled")).id).toBe(o.id);
    // Not brought over again.
    await s.restart();
    expect(s.front.imported).toBe(true);
  },
);

play("what does not come over as it was on the disk counts as not brought over", async (s) => {
  await s.trading();
  await s.crash();
  s.toOldDisk();
  s.front.spoil = true;
  const starting = s.up();
  await s.until(() => s.front.generation >= 3);
  expect(s.front.imported).toBe(false);
  // Once it comes over as it was, the engine starts with it.
  s.front.spoil = false;
  await starting;
  expect(s.front.imported).toBe(true);
  await s.until(() => s.trader.state === "running");
});
