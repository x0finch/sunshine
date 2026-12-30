// What the phone hands over once the owner put a finger on it: an order signed for the exchange, a
// question signed with a trade key, or a new key. Each is checked here as the engine checks it.
import { createHmac } from "node:crypto";
import { SIGNERS } from "@sunshine/capabilities/sign";
import { fromBase64Url, hashOf, toBase64Url, type Bytes } from "@sunshine/shared/bytes";
import type { ShownOrder } from "@sunshine/shared/records";
import { Envelope, keyBinding } from "@sunshine/shared/requests";
import { unseal } from "@sunshine/shared/seal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { signedByOwner } from "../../../apps/engine/src/owner/owner.ts";
import type { SoftPasskey } from "../../shared/test/passkey.ts";
import { addKey, NoSigner, signOrder, useKey, type With } from "../src/envelopes.ts";
import { lock, NoPrf, open, touch } from "../src/vault.ts";
import { type Browser, ORIGIN, type Page, phone, RP } from "./phone.ts";

const { okx } = SIGNERS;
const TRADE = { key: "7f3a-key-id", secret: "A1B2C3D4E5F6-secret", passphrase: "open sesame 42" };
const KEY_ID = "2f0c1a52-6f0e-4c58-9b1e-0d3a5a1b7c11";
const ORDER_ID = "order-31";
const NOW = "2026-12-30T08:00:00.000Z";
/** The engine's clock is this far ahead of the phone's. */
const AHEAD = 4_500;
const ENGINE_NOW = "2026-12-30T08:00:04.500Z";
const BODY = JSON.stringify({
  ...{ instId: "BTC-USD-270924-100000-C", tdMode: "cross", clOrdId: "sun1" },
  ...{ side: "sell", ordType: "ioc", px: "0.05", sz: "50" },
});
const SHOWN: ShownOrder = {
  id: ORDER_ID,
  capability: "okx",
  key: KEY_ID,
  account: "主账户",
  strategy: "试单",
  position: "卖出后持有 50 张",
  estimate: [],
  expiresAt: "2026-12-30T08:10:00.000Z",
  request: { method: "POST", url: "https://www.okx.com/api/v5/trade/order", body: BODY },
};

/** An engine: the key things are sealed to, and the passkeys its configuration names. */
async function engine(...passkeys: SoftPasskey[]) {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
  const point = await crypto.subtle.exportKey("raw", pair.publicKey);
  const listed = passkeys.map(async (p) => ({ credentialId: p.id, spki: await p.spki() }));
  const config = { owner: await Promise.all(listed), rpId: RP, origin: ORIGIN } as never;
  return {
    sealKey: toBase64Url(new Uint8Array(point)),
    opens: (e: Envelope, bound: Bytes) => unseal(pair.privateKey, e.sealed!, bound),
    seesOwner: (e: Envelope) => signedByOwner(e.request, e.assertion, config),
  };
}
/** What OKX works out for itself from the secret it has of the key. */
const okxSignature = (at: string, method: string, path: string, body: string): string =>
  createHmac("sha256", TRADE.secret)
    .update(at + method + path + body)
    .digest("base64");

let browser: Browser;
let page: Page;
beforeEach(() => {
  ({ browser, page } = phone("main", "iframe"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The owner's phone with the trade key on it, and the engine it talks to. */
async function owner(prf: "bytes" | "none" = "bytes") {
  const passkey = await browser.passkey();
  const added = await touch(toBase64Url(await hashOf("add")), RP, passkey.id);
  const locked = await lock(KEY_ID, TRADE, added.secret, passkey.id);
  if (prf === "none") {
    // The same person on a phone whose passkey gives out no secret.
    const old = await browser.passkey("none");
    browser.only(old);
    locked.credential = old.id;
  }
  const its = await engine(passkey);
  const on: With = { rpId: RP, engine: its.sealKey, ahead: AHEAD };
  browser.asked = 0;
  return { passkey, locked, its, on };
}

describe("an order the owner signs", () => {
  it("is taken by the engine: the owner's passkey signed this very request", async () => {
    const { locked, its, on } = await owner();
    const envelope = await signOrder(ORDER_ID, SHOWN, locked, on);
    expect(Envelope.parse(envelope)).toEqual(envelope);
    expect(envelope.request).toMatchObject({ kind: "signOrder", target: ORDER_ID });
    expect(await its.seesOwner(envelope)).toBe(true);
    const changed = { ...envelope, request: { ...envelope.request, target: "order-32" } };
    expect(await its.seesOwner(changed as Envelope)).toBe(false);
  });

  it("names what was shown: another order's words make another request", async () => {
    const { locked, on } = await owner();
    const envelope = await signOrder(ORDER_ID, SHOWN, locked, on);
    const hash = Buffer.from(await hashOf(SHOWN)).toString("hex");
    expect(envelope.request).toMatchObject({ hash });
    const other = { ...SHOWN, position: "卖出后持有 5 张" };
    const second = await signOrder(ORDER_ID, other, locked, on);
    expect(second.request).not.toMatchObject({ hash });
  });

  it("carries the exchange's request signed with the trade key, for the engine's moment", async () => {
    const { locked, its, on } = await owner();
    const envelope = await signOrder(ORDER_ID, SHOWN, locked, on);
    const signed = (await its.opens(envelope, await hashOf(SHOWN))) as {
      headers: Record<string, string>;
    };
    expect(envelope.request).toMatchObject({ signedAt: ENGINE_NOW });
    expect(okx.readSigner(SHOWN.request, signed, ENGINE_NOW)).toBe(TRADE.key);
    expect(signed).toMatchObject(SHOWN.request);
    expect(signed.headers["OK-ACCESS-SIGN"]).toBe(
      okxSignature(ENGINE_NOW, "POST", "/api/v5/trade/order", BODY),
    );
    expect(signed.headers["OK-ACCESS-PASSPHRASE"]).toBe(TRADE.passphrase);
  });

  it("can be taken for two minutes of the engine's clock", async () => {
    const { locked, on } = await owner();
    const envelope = await signOrder(ORDER_ID, SHOWN, locked, on);
    expect(envelope.request.expiresAt).toBe("2026-12-30T08:02:04.500Z");
  });

  it("is sealed: who carries it reads no key, and it opens for no other order", async () => {
    const { locked, its, on } = await owner();
    const envelope = await signOrder(ORDER_ID, SHOWN, locked, on);
    const carried = JSON.stringify(envelope);
    const bytes = Buffer.from(fromBase64Url(envelope.sealed!.data));
    for (const part of Object.values(TRADE)) {
      expect(carried).not.toContain(part);
      expect(bytes.includes(part)).toBe(false);
    }
    expect(envelope.locked).toBeNull();
    const other = await hashOf({ ...SHOWN, id: "order-32" });
    await expect(its.opens(envelope, other)).rejects.toMatchObject({ name: "OperationError" });
    const another = await engine();
    await expect(another.opens(envelope, await hashOf(SHOWN))).rejects.toMatchObject({
      name: "OperationError",
    });
  });

  it("takes one fingerprint", async () => {
    const { locked, on } = await owner();
    await signOrder(ORDER_ID, SHOWN, locked, on);
    expect(browser.asked).toBe(1);
  });

  it("is signed with no frame on the page", async () => {
    const { locked, on } = await owner();
    page.add("iframe");
    await signOrder(ORDER_ID, SHOWN, locked, on);
    expect(page.tags).toEqual(["main"]);
  });

  it("of an exchange the phone does not know is not signed, and no finger is asked for", async () => {
    const { locked, on } = await owner();
    const strange = { ...SHOWN, capability: "constructor" };
    await expect(signOrder(ORDER_ID, strange, locked, on)).rejects.toBeInstanceOf(NoSigner);
    expect(browser.asked).toBe(0);
  });

  it("is not signed where the passkey gives out no secret: the key stays shut", async () => {
    const { locked, on } = await owner("none");
    await expect(signOrder(ORDER_ID, SHOWN, locked, on)).rejects.toBeInstanceOf(NoPrf);
  });
});

describe("a trade key used for one question", () => {
  const OF = { id: KEY_ID, capability: "okx", secret: "trade" };

  it("signs the question of whose key it is, and nothing that trades", async () => {
    const { locked, its, on } = await owner();
    const envelope = await useKey(OF, locked, on);
    expect(Envelope.parse(envelope)).toEqual(envelope);
    expect(envelope.request).toMatchObject({
      kind: "useKey",
      target: KEY_ID,
      signedAt: ENGINE_NOW,
    });
    expect(await its.seesOwner(envelope)).toBe(true);
    const bound = await keyBinding({ target: KEY_ID, secret: "trade", capability: "okx" });
    const signed = (await its.opens(envelope, bound)) as {
      method: string;
      url: string;
      headers: Record<string, string>;
    };
    expect(signed.method).toBe("GET");
    expect(signed.url).toBe("https://www.okx.com/api/v5/account/config");
    expect(okx.readSigner(okx.buildKeyInfoQuery(), signed, ENGINE_NOW)).toBe(TRADE.key);
    expect(signed.headers["OK-ACCESS-SIGN"]).toBe(
      okxSignature(ENGINE_NOW, "GET", "/api/v5/account/config", ""),
    );
  });

  it("is bound to that key's entry: it opens for no other", async () => {
    const { locked, its, on } = await owner();
    const envelope = await useKey(OF, locked, on);
    const other = await keyBinding({ target: KEY_ID, secret: "read", capability: "okx" });
    await expect(its.opens(envelope, other)).rejects.toMatchObject({ name: "OperationError" });
  });
});

describe("a key that is added", () => {
  const typed = { name: "主力", capability: "okx", key: TRADE };

  it("to sign with stays on the phone: the engine gets one signed question, never the key", async () => {
    const passkey = await browser.passkey();
    const its = await engine(passkey);
    const on: With = { rpId: RP, engine: its.sealKey, ahead: AHEAD };
    const envelope = await addKey({ ...typed, secret: "trade" }, on);
    expect(Envelope.parse(envelope)).toEqual(envelope);
    const { request } = envelope;
    expect(request).toMatchObject({ kind: "addKey", name: "主力", capability: "okx" });
    expect(request).toMatchObject({ secret: "trade", signedAt: ENGINE_NOW });
    expect(await its.seesOwner(envelope)).toBe(true);
    const bound = await keyBinding({ target: request.target, secret: "trade", capability: "okx" });
    const told = await its.opens(envelope, bound);
    expect(okx.readSigner(okx.buildKeyInfoQuery(), told, ENGINE_NOW)).toBe(TRADE.key);
    expect(JSON.stringify(told)).not.toContain(TRADE.secret);
  });

  it("to sign with is kept locked under the passkey that added it, and opens with it", async () => {
    const passkey = await browser.passkey();
    const its = await engine(passkey);
    const on: With = { rpId: RP, engine: its.sealKey, ahead: AHEAD };
    const envelope = await addKey({ ...typed, secret: "trade" }, on);
    const kept = envelope.locked!;
    expect(kept.credential).toBe(passkey.id);
    for (const part of Object.values(TRADE)) expect(JSON.stringify(envelope)).not.toContain(part);
    const { secret } = await touch(toBase64Url(await hashOf("sign")), RP, kept.credential);
    expect(await open(envelope.request.target, kept, secret)).toEqual(TRADE);
  });

  it("to sign with is not added where the passkey gives out no secret", async () => {
    const passkey = await browser.passkey("none");
    const its = await engine(passkey);
    const on: With = { rpId: RP, engine: its.sealKey, ahead: AHEAD };
    await expect(addKey({ ...typed, secret: "trade" }, on)).rejects.toBeInstanceOf(NoPrf);
  });

  it("for the engine to read with is sealed to the engine whole, and not kept on the phone", async () => {
    const passkey = await browser.passkey("none");
    const its = await engine(passkey);
    const on: With = { rpId: RP, engine: its.sealKey, ahead: AHEAD };
    const envelope = await addKey({ ...typed, secret: "read" }, on);
    expect(envelope.locked).toBeNull();
    expect(await its.seesOwner(envelope)).toBe(true);
    const target = envelope.request.target;
    const bound = await keyBinding({ target, secret: "read", capability: "okx" });
    expect(await its.opens(envelope, bound)).toEqual(TRADE);
    for (const part of Object.values(TRADE)) expect(JSON.stringify(envelope)).not.toContain(part);
  });

  it("of an exchange the phone does not know is not asked a finger for", async () => {
    await browser.passkey();
    const on: With = { rpId: RP, engine: (await engine()).sealKey, ahead: AHEAD };
    const strange = { ...typed, capability: "constructor", secret: "trade" };
    await expect(addKey(strange, on)).rejects.toBeInstanceOf(NoSigner);
    expect(browser.asked).toBe(0);
  });
});
