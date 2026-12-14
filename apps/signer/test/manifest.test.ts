// A strategy put live by a version 3 registration: the whole manifest, the environment and the
// strategy's two library keys, signed with the human's passkey. The signer hashes the manifest
// itself, asks OKX about the trade key before it holds the enable, and keeps one strategy to a
// subaccount uid among the strategies enabled.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { RETIRED } from "../src/checks.ts";
import { bodyHash, seal } from "../src/codec.ts";
import { manifestHash, type Manifest } from "../src/contracts.ts";
import { shortCode } from "../src/shortcode.ts";
import type { ItemBody, Order } from "../src/types.ts";
import { UID, order, passkey, rawHex, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";
import { softPasskey } from "./helpers/passkey.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/vectors/manifest.json", import.meta.url), "utf8"),
);
const HOSTED: Manifest = Object.freeze(vectors.valid[0].manifest);
const STRATEGY = HOSTED.id;
const OTHER_UID = "448899";
const itemKey = generateKeyPairSync("ed25519").privateKey;

let w: World;
let nonce: number;
let regs: number;
beforeEach(async () => {
  w = await world();
  nonce = 0;
  regs = 0;
});

const expiry = () =>
  new Date(w.clock.now.getTime() + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A version 3 registration approved with `approver` (the configured passkey by default). */
function register(body: Record<string, unknown>, approver = passkey) {
  regs += 1;
  const full = {
    version: 3,
    type: "strategy_registration",
    strategy: STRATEGY,
    nonce: regs.toString(16).padStart(32, "0"),
    expires_at: expiry(),
    ...body,
  };
  const id = bodyHash(full);
  w.store.addRegistration(id, full, approver.approve(id));
  return { id, body: full };
}

const enable = (
  manifest: Manifest = HOSTED,
  over: Record<string, unknown> = {},
  approver = passkey,
) =>
  register(
    {
      action: "enable",
      env: "demo",
      manifest,
      keys: { trade: "ef".repeat(32), read: "12".repeat(32) },
      subaccount_uid: OTHER_UID,
      item_public_key: rawHex(itemKey),
      strategy: manifest.id,
      ...over,
    },
    approver,
  );

const disable = (manifest: Manifest = HOSTED) =>
  register({ action: "disable", strategy: manifest.id, manifest_hash: manifestHash(manifest) });

function submit(action: ItemBody["action"], over: Partial<ItemBody> = {}): string {
  const body: ItemBody = {
    version: 3,
    type: "item",
    strategy: STRATEGY,
    request_id: `req-${String(nonce).padStart(4, "0")}`,
    nonce: nonce++,
    expires_at: "2026-12-08T09:30:00Z",
    env: "demo",
    action,
    ...over,
  };
  const sealed = seal(body, itemKey);
  w.store.addItem(sealed);
  return sealed.id;
}
const open = (over: Partial<Order> = {}, item: Partial<ItemBody> = {}) =>
  submit({ kind: "open", order: order({ size: "2", ...over }) }, item);

const detail = (id: string) =>
  w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body.detail;

async function live(manifest: Manifest = HOSTED, over = {}) {
  const s = w.signer(over);
  await s.start();
  enable(manifest);
  await s.tick();
  return s;
}

describe("a version 3 enable", () => {
  it("puts the strategy live on its uid with its trade key, and every order waits for the passkey", async () => {
    const s = await live();
    await w.bot.idle();
    expect(w.telegram.edits().at(-1)?.text).toMatch(`${STRATEGY} is live on uid ${OTHER_UID}`);
    // Checked as it is held, and again as the hold ends, before its key is put in use.
    expect(w.keys.calls).toEqual([
      `check ${STRATEGY} efef ${OTHER_UID} demo`,
      `check ${STRATEGY} efef ${OTHER_UID} demo`,
      `use ${STRATEGY} efef`,
    ]);
    const ok = open();
    await s.tick();
    expect(await w.waiting(ok)).toBe(true);
    w.approve(ok);
    await s.tick();
    expect(w.statuses(ok)).toEqual(["accepted", "sent"]);
  });

  it("refuses an item of version 2, which named a slot and a subaccount", async () => {
    const s = await live();
    const old = open({}, {
      version: 2,
      slot: "main-trade",
      subaccount: "sma",
    } as unknown as Partial<ItemBody>);
    await s.tick();
    expect(w.statuses(old)).toEqual(["rejected"]);
    expect(detail(old)).toBe(RETIRED);
    // Refused before its nonce is checked: the strategy's next item still takes 0.
    const next = open({ size: "1" }, { nonce: 0 });
    await s.tick();
    expect(await w.waiting(next)).toBe(true);
  });

  it("is refused when the manifest was changed after the passkey signed", async () => {
    const s = w.signer();
    await s.start();
    enable();
    const signed = w.store.registrations.at(-1)!;
    const body = structuredClone(signed.body) as { manifest: Manifest };
    body.manifest.title = "another strategy";
    signed.body = body;
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(/refused: schema: id: not the hash of the body/);
    const refused = open();
    await s.tick();
    expect(detail(refused)).toMatch(`strategy ${STRATEGY} is not registered`);
  });

  it("is refused when another passkey signed it", async () => {
    const s = w.signer();
    await s.start();
    enable(HOSTED, {}, softPasskey());
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(/refused: passkey did not verify/);
  });

  it("is refused when the venue does not take its trade key now", async () => {
    const s = w.signer();
    await s.start();
    w.keys.refusal = "the key is not of the subaccount the enable names (uid)";
    enable();
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(
      /refused: the key is not of the subaccount the enable names \(uid\)/,
    );
    expect(w.keys.calls.filter((c) => c.startsWith("use"))).toEqual([]);
    const refused = open();
    await s.tick();
    expect(detail(refused)).toMatch(`strategy ${STRATEGY} is not registered`);
  });

  it("says in one Telegram sentence what it enables: environment, manifest, code, trade key and uid", async () => {
    const s = w.signer({ holdMs: 10_000 });
    await s.start();
    const { id } = enable();
    await s.tick();
    await w.bot.idle();
    const text = w.telegram.sent().find((t) => t.startsWith(`启用 ${STRATEGY}（模拟盘）`)) ?? "";
    expect(text).toBe(
      `启用 ${STRATEGY}（模拟盘）：交易密钥 ${"ef".repeat(6)}，子账户 UID ${OTHER_UID}（${shortCode(id)}），10 秒后生效，可撤销或立即生效。`,
    );
    expect(text).not.toContain("\n");
  });
});

describe("one strategy to a subaccount", () => {
  it("refuses an enable on a uid another enabled strategy trades in, and takes it once that one is off", async () => {
    const s = await live();
    const other = { ...HOSTED, id: "Other-001" };
    enable(other, { subaccount_uid: UID });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(`refused: subaccount uid ${UID} belongs to SmaStrike-001`);
    w.register("disable");
    await s.tick();
    enable(other, { subaccount_uid: UID, nonce: "ff".repeat(16) });
    await s.tick();
    expect(s.manifest("Other-001")).toEqual(other);
  });

  it("refuses moving a live strategy to the other environment: it is taken off first", async () => {
    const s = await live();
    enable(HOSTED, { env: "live" });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(
      `refused: ${STRATEGY} is live for demo: take it off before enabling it for live`,
    );
    disable();
    await s.tick();
    enable(HOSTED, { env: "live" });
    await s.tick();
    expect(w.keys.calls.at(-1)).toBe(`use ${STRATEGY} efef`);
  });

  it("takes a new version of a live strategy, with new keys, without naming the last one", async () => {
    const s = await live();
    const next = { ...HOSTED, title: "a new version" };
    enable(next, { keys: { trade: "34".repeat(32), read: "56".repeat(32) } });
    await s.tick();
    expect(s.manifest(STRATEGY)).toEqual(next);
    expect(w.keys.calls.at(-1)).toBe(`use ${STRATEGY} 3434`);
  });
});

describe("a disable", () => {
  it("takes only the live manifest off, and a restart remembers it", async () => {
    const s = await live();
    register({ action: "disable", manifest_hash: "cd".repeat(32) });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(/refused: names a manifest that is not the live one/);
    disable();
    await s.tick();
    expect(w.keys.calls.at(-1)).toBe(`takeOff ${STRATEGY} efef`);
    const off = open({ size: "1" });
    await s.tick();
    expect(detail(off)).toMatch(`strategy ${STRATEGY} is not registered`);
    const restarted = w.signer();
    await restarted.start();
    const still = open({ size: "1" }, { nonce: 0 });
    await restarted.tick();
    expect(detail(still)).toMatch(`strategy ${STRATEGY} is not registered`);
    // Enabled again: the refused items spent no nonce.
    enable();
    await restarted.tick();
    const back = open({ size: "1", price: "0.0156" }, { nonce: 0 });
    await restarted.tick();
    expect(await w.waiting(back)).toBe(true);
  });
});

describe("retired registrations", () => {
  it("refuses a version 1 and a version 2 enable: the live manifest stays", async () => {
    const s = await live();
    const old = (version: number, n: string) => {
      const body = {
        version,
        type: "strategy_registration",
        action: "enable",
        strategy: STRATEGY,
        env: "demo",
        manifest: { ...HOSTED, subaccount: "sma" },
        item_public_key: rawHex(itemKey),
        nonce: n,
        expires_at: expiry(),
      };
      const id = bodyHash(body);
      w.store.addRegistration(id, body, passkey.approve(id));
    };
    old(1, "e1".repeat(16));
    old(2, "e2".repeat(16));
    await s.tick();
    const retired =
      "refused: versions 1 and 2 are retired: an enable names the strategy's two keys";
    expect(w.alerts.filter((a) => a.includes(retired))).toHaveLength(2);
    expect(s.manifest(STRATEGY)).toEqual(HOSTED);
  });
});
