// What the owner is told when nothing was signed, what stands in the way of a signature, and what is
// asked of him without one.
import { NoPrf, NotSeen } from "@sunshine/signing/vault";
import type { OrderPage } from "@sunshine/shared/views";
import { describe, expect, it } from "vite-plus/test";
import { ApiError, sign, type Me } from "@/api";
import { whyNot } from "@/sign/sign-order";
import { whyUnsigned } from "@/sign/why";
import { order } from "./made";

describe("why nothing was signed", () => {
  const SO = "没有签名";
  it("a face that was not seen is said so, and may be tried again", () => {
    expect(whyUnsigned(new NotSeen(), SO)).toEqual(["刷脸没有完成，没有签名", "可以再试一次"]);
  });
  it("a face that was not seen is followed by what its caller says helps", () => {
    expect(whyUnsigned(new NotSeen(), SO, "请重新打开这张单")[1]).toBe("请重新打开这张单");
  });
  it("a passkey that gives out no secret cannot open the trade key: another phone helps", () => {
    expect(whyUnsigned(new NoPrf(), SO)).toEqual([
      "交易密钥打不开，没有签名",
      "请用 iOS 18.4 以上，或添加密钥时用的那台手机",
    ]);
  });
  it("a key that does not open for any other reason is to be added again", () => {
    for (const e of [new DOMException("bad", "OperationError"), new Error("x"), "text", null])
      expect(whyUnsigned(e, SO)).toEqual([
        "交易密钥打不开，没有签名",
        "再试一次，还不行就到密钥页重新添加",
      ]);
  });
  it("who was seen is not asked for their face again", () => {
    for (const e of [new NoPrf(), new Error("x")])
      expect(whyUnsigned(e, SO, "可以再刷一次脸").join()).not.toContain("刷");
  });
  it("what the service answered is said in its own words, with what did not happen", () => {
    const e = new ApiError(409, "这张单已经过期");
    expect(whyUnsigned(e, "订单没有发出")).toEqual(["这张单已经过期", "订单没有发出"]);
  });
});

describe("what stands in the way of signing an order", () => {
  const page = (change: Partial<OrderPage> = {}): OrderPage => ({
    order: order("a", "waiting"),
    version: { release: 1, draft: null },
    ...{ steps: [], sealKey: "", link: "online", signed: false },
    engine: { stop: "normal", sealKey: "", version: "1" },
    now: "2026-12-30T08:00:00.000Z",
    ...change,
  });
  const stopped = { stop: "stopped", sealKey: "", version: "1" };

  it("is nothing while the engine is there and not stopped", () => {
    expect(whyNot(page(), false)).toBe("");
  });
  it("is the emergency stop until it is lifted", () => {
    expect(whyNot(page({ engine: stopped }), false)).toBe("紧急停止中，解除后才能签名");
  });
  it("is an engine that is away, before the stop it may also be under", () => {
    const away = page({ link: "offline", engine: stopped });
    expect(whyNot(away, false)).toBe("引擎离线，恢复后才能签名");
  });
  it("is a signature already handed over, before anything else: not to sign again", () => {
    const signed = page({ signed: true, link: "offline", engine: stopped });
    expect(whyNot(signed, false)).toBe("已签名，引擎还没有回复。结果出来前不要再签");
  });
  it("while a signature is on its way to an engine that went away says not to sign again", () => {
    expect(whyNot(page({ link: "offline" }), true)).toBe(
      "引擎离线，结果还不清楚。它恢复后会自己查询，不要再签",
    );
  });
  it("while a signature is on its way to an engine that is there is nothing yet", () => {
    expect(whyNot(page({ signed: true, engine: stopped }), true)).toBe("");
  });
});

describe("what the owner asks for", () => {
  const me: Me = {
    ...{ role: "owner", name: "owner", setup: true, rpId: "sunshine.test" },
    ...{ origin: "https://sunshine.test", now: "2026-12-30T08:00:00.000Z" },
  };
  // Nothing here has a passkey to give: whoever asks for one is told so.
  it("to stop the engine or to reject an order is handed over without his passkey", async () => {
    for (const wish of [
      { kind: "stop", target: "engine" },
      { kind: "rejectOrder", target: "1001" },
    ] as const) {
      const asked = await sign(wish, me);
      expect(asked).toMatchObject({ request: wish, assertion: null, sealed: null, locked: null });
    }
  });
  it("to go on after a stop is not handed over without it", async () => {
    await expect(sign({ kind: "lift", target: "engine" }, me)).rejects.toThrow(
      "WebAuthn is not supported",
    );
  });
});
