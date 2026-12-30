// A trade key on the phone: locked under what only the owner's passkey gives out, and opened by it.
import { fromBase64Url, hashOf, toBase64Url, utf8 } from "@sunshine/shared/bytes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { signedByOwner } from "../../../apps/engine/src/owner/owner.ts";
import { isAlone } from "../src/alone.ts";
import { lock, NoPrf, NotSeen, open, timed, touch, wipe } from "../src/vault.ts";
import { type Browser, ORIGIN, type Page, phone, RP } from "./phone.ts";

const KEY = { key: "7f3a-key-id", secret: "A1B2C3D4E5F6-secret", passphrase: "open sesame 42" };
const ID = "2f0c1a52-6f0e-4c58-9b1e-0d3a5a1b7c11";
const challenge = async (said: string) => toBase64Url(await hashOf({ said }));

let browser: Browser;
let page: Page;
beforeEach(() => ({ browser, page } = phone("main", "iframe", "p", "iframe")));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Locks the key under a new passkey of this phone, as adding one does. */
async function locked(id = ID) {
  const passkey = await browser.passkey();
  const { secret } = await touch(await challenge("add"), RP);
  return { passkey, locked: await lock(id, KEY, secret, passkey.id) };
}

describe("a trade key locked under a passkey", () => {
  it("opens with that passkey, to the key that was typed", async () => {
    const mine = await locked();
    const { secret } = await touch(await challenge("sign"), RP, mine.locked.credential);
    expect(await open(ID, mine.locked, secret)).toEqual(KEY);
  });

  it("does not open with another passkey", async () => {
    const mine = await locked();
    const other = await browser.passkey();
    const { secret } = await touch(await challenge("sign"), RP, other.id);
    expect(secret).not.toBeNull();
    await expect(open(ID, mine.locked, secret)).rejects.toMatchObject({ name: "OperationError" });
  });

  it("does not open as another key's entry", async () => {
    const mine = await locked();
    const { secret } = await touch(await challenge("sign"), RP, mine.locked.credential);
    const elsewhere = "9d2b7c1e-3a44-4f0a-8e55-6b7c8d9e0f12";
    await expect(open(elsewhere, mine.locked, secret)).rejects.toMatchObject({
      name: "OperationError",
    });
  });

  it("is stored with nothing of the key readable in it", async () => {
    const mine = await locked();
    const stored = JSON.stringify(mine.locked);
    const bytes = Buffer.from(fromBase64Url(mine.locked.data));
    for (const part of Object.values(KEY)) {
      expect(stored).not.toContain(part);
      expect(bytes.includes(Buffer.from(utf8(part)))).toBe(false);
    }
    expect(mine.locked.credential).toBe(mine.passkey.id);
  });

  it("is locked anew each time: the same key twice is not the same stored text", async () => {
    const passkey = await browser.passkey();
    const first = await touch(await challenge("add"), RP);
    const second = await touch(await challenge("add"), RP);
    const one = await lock(ID, KEY, first.secret, passkey.id);
    const two = await lock(ID, KEY, second.secret, passkey.id);
    expect(two.data).not.toBe(one.data);
    expect(two.iv).not.toBe(one.iv);
  });

  it("opens the same where the browser hands the passkey's secret out as text", async () => {
    const passkey = await browser.passkey("text");
    const added = await touch(await challenge("add"), RP);
    const kept = await lock(ID, KEY, added.secret, passkey.id);
    const { secret } = await touch(await challenge("sign"), RP, passkey.id);
    expect(await open(ID, kept, secret)).toEqual(KEY);
  });
});

describe("a passkey that gives out no secret", () => {
  it("locks nothing: the key is not stored under nothing", async () => {
    const passkey = await browser.passkey("none");
    const { secret } = await touch(await challenge("add"), RP);
    expect(secret).toBeNull();
    await expect(lock(ID, KEY, secret, passkey.id)).rejects.toBeInstanceOf(NoPrf);
  });

  it("opens nothing, and says so as the lack of a secret", async () => {
    const mine = await locked();
    const old = await browser.passkey("none");
    const { secret } = await touch(await challenge("sign"), RP, old.id);
    await expect(open(ID, mine.locked, secret)).rejects.toBeInstanceOf(NoPrf);
  });
});

describe("one fingerprint", () => {
  it("signs exactly the challenge it was asked with, as the engine checks it", async () => {
    const passkey = await browser.passkey();
    const request = {
      id: ID,
      kind: "lift",
      target: "engine",
      expiresAt: "2026-12-30T08:02:00.000Z",
    };
    const { assertion } = await touch(toBase64Url(await hashOf(request)), RP);
    const owner = [{ credentialId: passkey.id, spki: await passkey.spki() }];
    const config = { owner, rpId: RP, origin: ORIGIN } as never;
    expect(await signedByOwner(request, assertion, config)).toBe(true);
    const other = { ...request, target: "trader" };
    expect(await signedByOwner(other, assertion, config)).toBe(false);
  });

  it("asks for the passkey the key is under, and for no other", async () => {
    const mine = await browser.passkey();
    await browser.passkey();
    const { assertion } = await touch(await challenge("sign"), RP, mine.id);
    expect(assertion.credentialId).toBe(mine.id);
  });

  it("that the person cancels is told as not seen", async () => {
    await browser.passkey();
    browser.cancels = true;
    await expect(touch(await challenge("sign"), RP)).rejects.toBeInstanceOf(NotSeen);
  });

  it("on a phone without the passkey the key is under is told as not seen", async () => {
    const mine = await locked();
    const guest = await browser.passkey();
    browser.only(guest);
    const asked = touch(await challenge("sign"), RP, mine.locked.credential);
    await expect(asked).rejects.toBeInstanceOf(NotSeen);
  });
});

describe("the page a key is opened on", () => {
  it("has no frame left on it once a key was opened, and keeps the rest", async () => {
    const mine = await locked();
    const { secret } = await touch(await challenge("sign"), RP, mine.locked.credential);
    expect(page.tags).toContain("iframe");
    await open(ID, mine.locked, secret);
    expect(page.tags).toEqual(["main", "p"]);
  });

  it("has its frames taken away even when the key does not open", async () => {
    const mine = await locked();
    await expect(open(ID, mine.locked, null)).rejects.toBeInstanceOf(NoPrf);
    expect(page.tags).toEqual(["main", "p"]);
  });

  it("may have frames again once the key is closed, opened or not", async () => {
    const mine = await locked();
    const { secret } = await touch(await challenge("sign"), RP, mine.locked.credential);
    await open(ID, mine.locked, secret);
    expect(isAlone()).toBe(false);
    await expect(open(ID, mine.locked, null)).rejects.toBeInstanceOf(NoPrf);
    expect(isAlone()).toBe(false);
  });
});

describe("the time of a signature", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-30T08:00:00.000Z"));
  });

  it("is the engine's clock where that is ahead of the phone's", () => {
    expect(timed(4_500).signedAt).toBe("2026-12-30T08:00:04.500Z");
  });

  it("is the engine's clock where that is behind the phone's", () => {
    expect(timed(-90_000).signedAt).toBe("2026-12-30T07:58:30.000Z");
  });

  it("lets the engine take the request for two minutes from then", () => {
    expect(timed(4_500).expiresAt).toBe("2026-12-30T08:02:04.500Z");
  });
});

describe("what opened a key", () => {
  it("is wiped: nothing of it is left in memory", () => {
    const secret = new Uint8Array([7, 7, 7, 7]).buffer;
    wipe(secret, null);
    expect([...new Uint8Array(secret)]).toEqual([0, 0, 0, 0]);
  });
});
