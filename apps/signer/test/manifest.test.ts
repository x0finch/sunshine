// Batch 2 (S1, S2): a strategy put live by a version 2 registration, which carries its whole
// manifest. The signer hashes the manifest itself, verifies the passkey over the registration,
// and enforces the manifest's subaccount, trade slots and limits, cumulative ones included,
// never looser than its deploy rules. Deploy rules here: BTC-USD- only, size 20, band 0.2.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { RETIRED } from "../src/checks.ts";
import { bodyHash, clientOrderId, seal } from "../src/codec.ts";
import { manifestHash, type Manifest } from "../src/contracts.ts";
import { shortCode } from "../src/shortcode.ts";
import type { ItemBody, Order } from "../src/types.ts";
import { INSTRUMENT, order, passkey, rawHex, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";
import { softPasskey } from "./helpers/passkey.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/vectors/manifest.json", import.meta.url), "utf8"),
);
const HOSTED: Manifest = Object.freeze(vectors.valid[0].manifest);
const STRATEGY = HOSTED.id;
const SUB = HOSTED.subaccount;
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

/** A version 2 registration approved with `approver` (the configured passkey by default). */
function register(body: Record<string, unknown>, approver = passkey) {
  regs += 1;
  const full = {
    version: 2,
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

const enable = (manifest: Manifest = HOSTED, approver = passkey) =>
  register(
    {
      action: "enable",
      env: "demo",
      manifest,
      item_public_key: rawHex(itemKey),
      strategy: manifest.id,
    },
    approver,
  );

function submit(action: ItemBody["action"], over: Partial<ItemBody> = {}): string {
  const body: ItemBody = {
    version: 2,
    type: "item",
    strategy: STRATEGY,
    slot: "main-trade",
    request_id: `req-${String(nonce).padStart(4, "0")}`,
    nonce: nonce++,
    expires_at: "2026-12-08T09:30:00Z",
    env: "demo",
    subaccount: SUB,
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

const limits = (over: Partial<Manifest["limits"]>): Manifest => ({
  ...HOSTED,
  limits: { ...HOSTED.limits, ...over },
});

async function live(manifest: Manifest = HOSTED, over = {}) {
  const s = w.signer(over);
  await s.start();
  enable(manifest);
  await s.tick();
  return s;
}

async function fill(s: Awaited<ReturnType<typeof live>>, id: string, size: string) {
  w.approve(id);
  await s.tick();
  w.venue.fill(clientOrderId(id), size, true);
  await s.tick();
}

describe("a version 2 enable", () => {
  it("puts the strategy live with the manifest's subaccount and trade slot", async () => {
    const s = await live();
    await w.bot.idle();
    expect(w.telegram.edits().at(-1)?.text).toMatch(`${STRATEGY} is live on ${SUB}`);
    const ok = open();
    await s.tick();
    expect(await w.waiting(ok)).toBe(true);
    w.approve(ok);
    await s.tick();
    expect(w.statuses(ok)).toEqual(["accepted", "sent"]);
  });

  it("refuses items for another slot, another subaccount, or of version 1", async () => {
    const s = await live();
    const readSlot = open({}, { slot: "main-read" });
    const elsewhere = open({}, { subaccount: "sma" });
    const { slot: _, ...v1 } = { slot: "", version: 1 as const };
    const old = open({}, v1 as Partial<ItemBody>);
    await s.tick();
    expect(detail(readSlot)).toMatch("slot main-read is not a trade slot");
    expect(detail(elsewhere)).toMatch(`subaccount sma is not ${STRATEGY}'s`);
    expect(w.statuses(old)).toEqual(["rejected"]);
  });

  it("is refused when the manifest was changed after the passkey signed", async () => {
    const s = w.signer();
    await s.start();
    enable();
    const signed = w.store.registrations.at(-1)!;
    const body = structuredClone(signed.body) as { manifest: Manifest };
    body.manifest.limits.max_size = "20";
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
    enable(HOSTED, softPasskey());
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(/refused: passkey did not verify/);
  });

  it("shows the mode, the manifest and code short codes and every limit in Telegram", async () => {
    const s = w.signer({ holdMs: 10_000 });
    await s.start();
    const { id } = enable();
    await s.tick();
    await w.bot.idle();
    const text =
      w.telegram.sent().find((t) => t.startsWith(`启用策略（模拟盘）${shortCode(id)}`)) ?? "";
    expect(text).toContain("模式 托管");
    expect(text).toContain(`策略描述 ${shortCode(manifestHash(HOSTED))}`);
    expect(text).toContain(`代码 ${shortCode(HOSTED.code!.hash)}`);
    expect(text).toContain("交易密钥槽 main-trade");
    expect(text).toContain("累计持仓 20 张 · 累计名义 2（币）");
    expect(text).toContain("单笔最大 5 张 · 价格带 0.05");
    expect(text).not.toMatch(/main-read/);
  });
});

describe("the manifest's limits", () => {
  it("never loosen the deploy rules", async () => {
    const s = await live(limits({ max_size: "50", max_open_contracts: "100", max_notional: "9" }));
    const big = open({ size: "21" });
    await s.tick();
    expect(detail(big)).toBe("size 21 exceeds 20");
  });

  it("tighten the deploy rules per order", async () => {
    const s = await live(limits({ max_size: "3", price_band: "0.01" }));
    const over = open({ size: "4" });
    const cheap = open({ size: "1", price: "0.0155" });
    await s.tick();
    expect(detail(over)).toBe("size 4 exceeds 3");
    expect(detail(cheap)).toMatch(/too far below the mark/);
  });

  it("cap the contracts held open, counting working orders as if filled", async () => {
    const s = await live(limits({ max_size: "5", max_open_contracts: "8", max_notional: "10" }));
    const first = open({ size: "5" });
    await s.tick();
    await fill(s, first, "5");
    const working = open({ size: "3" });
    await s.tick();
    expect(await w.waiting(working)).toBe(true);
    const third = open({ size: "1" });
    await s.tick();
    expect(detail(third)).toBe(`${STRATEGY} would hold 9 contracts open, over its limit of 8`);
    // A close gives room back once it fills.
    const close = submit({
      kind: "close",
      parent: first,
      order: order({ side: "buy", size: "2", price: "0.016" }),
    });
    await s.tick();
    await fill(s, close, "2");
    const fourth = open({ size: "2" });
    await s.tick();
    expect(await w.waiting(fourth)).toBe(true);
  });

  it("stop counting an instrument once the venue says it has expired", async () => {
    const later = "BTC-USD-270101-92000-P";
    w.venue.marks.set(later, "0.016");
    w.venue.sizes.set(later, "0.01");
    w.venue.expiries.set(INSTRUMENT, new Date("2026-12-18T08:00:00Z"));
    w.venue.expiries.set(later, new Date("2027-01-01T08:00:00Z"));
    const s = await live(limits({ max_size: "5", max_open_contracts: "5", max_notional: "10" }));
    const sold = open({ size: "5" });
    await s.tick();
    await fill(s, sold, "5");
    // Not yet expired: the contracts still count, whatever instrument the next order is on.
    const early = open({ size: "1", instrument: later });
    await s.tick();
    expect(detail(early)).toBe(`${STRATEGY} would hold 6 contracts open, over its limit of 5`);
    // Expired without a close, as a short option does: its room comes back.
    w.clock.now = new Date("2026-12-18T08:00:01Z");
    const next = open({ size: "5", instrument: later }, { expires_at: "2026-12-18T08:30:00Z" });
    await s.tick();
    expect(await w.waiting(next)).toBe(true);
  });

  it("cap the notional in the coin, from the venue's contract terms", async () => {
    // 0.01 BTC a contract: 0.05 is five contracts.
    const s = await live(
      limits({ max_size: "5", max_open_contracts: "100", max_notional: "0.05" }),
    );
    const four = open({ size: "4" });
    await s.tick();
    await fill(s, four, "4");
    const two = open({ size: "2" });
    await s.tick();
    expect(detail(two)).toBe(`${STRATEGY} would hold 0.06 notional open, over its limit of 0.05`);
    w.venue.sizes.delete(INSTRUMENT);
    const one = open({ size: "1" });
    await s.tick();
    expect(detail(one)).toBe(`no contract terms for ${INSTRUMENT} from the venue`);
  });

  it("are checked again at approval, and survive a restart", async () => {
    const m = limits({ max_size: "5", max_open_contracts: "6", max_notional: "10" });
    const s = await live(m);
    const a = open({ size: "4" });
    const b = open({ size: "2" });
    await s.tick();
    await fill(s, a, "4");
    const restarted = w.signer();
    await restarted.start();
    await restarted.tick();
    const c = open({ size: "1" });
    await restarted.tick();
    expect(detail(c)).toBe(`${STRATEGY} would hold 7 contracts open, over its limit of 6`);
    w.approve(b);
    await restarted.tick();
    expect(w.statuses(b)).toEqual(["accepted", "sent"]);
  });

  it("count a reprice as replacing what its parent has left, not adding to it", async () => {
    const s = await live(limits({ max_size: "5", max_open_contracts: "5", max_notional: "10" }));
    const parent = open({ size: "5" });
    await s.tick();
    w.approve(parent);
    await s.tick();
    w.venue.fill(clientOrderId(parent), "2", false);
    await s.tick();
    const reprice = submit({ kind: "reprice", parent, price: "0.0158" });
    await s.tick();
    expect(await w.waiting(reprice)).toBe(true);
    w.approve(reprice);
    await s.tick();
    expect(w.statuses(reprice)).toEqual(["accepted", "sent"]);
    expect(w.venue.placed().at(-1)).toBe(`place ${clientOrderId(reprice)} sell 3@0.0158`);
  });
});

describe("keys and sequence", () => {
  it("refuses a slot's items until its trade key is held", async () => {
    let held = false;
    const s = await live(HOSTED, { tradeKeyHeld: () => held });
    const early = open();
    await s.tick();
    expect(detail(early)).toBe("no trade key for slot main-trade yet");
    held = true;
    const later = open();
    await s.tick();
    expect(await w.waiting(later)).toBe(true);
  });

  it("lets a slot's item wait while its trade key is being settled, then takes it", async () => {
    // The strategy started the moment its read key arrived; its trade key is in its hold.
    let held = false;
    let pending = true;
    const s = await live(HOSTED, {
      tradeKeyHeld: () => held,
      tradeKeyPending: () => pending,
    });
    const first = open();
    await s.tick();
    expect(w.statuses(first)).toEqual([]);
    held = true;
    pending = false;
    await s.tick();
    expect(await w.waiting(first)).toBe(true);
  });

  it("takes a new version only if it names the last approved one", async () => {
    const s = await live();
    const stray = { ...HOSTED, title: "another", previous: "cd".repeat(32) };
    enable(stray);
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(/refused: does not replace the manifest last approved/);
    const next = { ...limits({ max_size: "1" }), previous: manifestHash(HOSTED) };
    enable(next);
    await s.tick();
    const two = open({ size: "2" });
    await s.tick();
    expect(detail(two)).toBe("size 2 exceeds 1");
    // Another version naming the first: the first is no longer the last approved.
    enable({ ...limits({ max_size: "4" }), previous: manifestHash(HOSTED) });
    await s.tick();
    expect(w.alerts.filter((a) => /does not replace/.test(a))).toHaveLength(2);
  });

  it("refuses a manifest in a subaccount another strategy holds, live or taken off", async () => {
    const s = await live();
    // The built-in strategy's subaccount, from the deploy config.
    enable({ ...HOSTED, id: "Other-001", subaccount: "sma" });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(/refused: subaccount sma belongs to SmaStrike-001/);
    enable({ ...HOSTED, id: "Other-002" });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(`refused: subaccount ${SUB} belongs to ${STRATEGY}`);
    register({ action: "disable", manifest_hash: manifestHash(HOSTED) });
    await s.tick();
    // Taken off, it may still hold positions there.
    enable({ ...HOSTED, id: "Other-003" });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(`refused: subaccount ${SUB} belongs to ${STRATEGY}`);
    const stranger = open({ size: "1" }, { strategy: "Other-003" });
    await s.tick();
    expect(detail(stranger)).toMatch("strategy Other-003 is not registered");
  });

  it("refuses a manifest on a uid another strategy holds under another name, live or taken off", async () => {
    const s = await live();
    const uid = HOSTED.subaccount_uid;
    enable({ ...HOSTED, id: "Other-001", subaccount: "other" });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(`refused: subaccount uid ${uid} belongs to ${STRATEGY}`);
    register({ action: "disable", manifest_hash: manifestHash(HOSTED) });
    await s.tick();
    // Taken off, it may still hold positions there; a restart remembers it.
    const restarted = w.signer();
    await restarted.start();
    enable({ ...HOSTED, id: "Other-002", subaccount: "other" });
    await restarted.tick();
    expect(w.alerts.join("\n")).toMatch(`refused: subaccount uid ${uid} belongs to ${STRATEGY}`);
    const stranger = open({ size: "1" }, { strategy: "Other-002", subaccount: "other" });
    await restarted.tick();
    expect(detail(stranger)).toMatch("strategy Other-002 is not registered");
    // On a uid of its own, the same strategy is taken.
    enable({ ...HOSTED, id: "Other-003", subaccount: "other", subaccount_uid: "448899" });
    await restarted.tick();
    expect(w.alerts.join("\n")).not.toMatch(/Other-003.*refused|refused.*Other-003/);
    expect(restarted.manifest("Other-003")?.subaccount_uid).toBe("448899");
  });

  it("refuses a new version that moves the strategy to another uid", async () => {
    const s = await live();
    const moved = { ...HOSTED, subaccount_uid: "448899", previous: manifestHash(HOSTED) };
    enable(moved);
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(
      `refused: ${STRATEGY} trades in subaccount uid ${HOSTED.subaccount_uid}; a new subaccount is a new strategy`,
    );
    expect(s.manifest(STRATEGY)).toEqual(HOSTED);
  });

  it("refuses a first enable that names a previous manifest", async () => {
    const s = w.signer();
    await s.start();
    enable({ ...HOSTED, previous: "cd".repeat(32) });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(/names a previous manifest, but none was approved/);
  });

  it("takes a disable only for the live manifest, and remembers it after", async () => {
    const s = await live();
    register({ action: "disable", manifest_hash: "cd".repeat(32) });
    await s.tick();
    expect(w.alerts.join("\n")).toMatch(/refused: names a manifest that is not the live one/);
    register({ action: "disable", manifest_hash: manifestHash(HOSTED) });
    await s.tick();
    const off = open({ size: "1" });
    await s.tick();
    expect(detail(off)).toMatch(`strategy ${STRATEGY} is not registered`);
    // After a restart, a new version must still name the one taken off, or be it again.
    const restarted = w.signer();
    await restarted.start();
    enable({ ...HOSTED, title: "fresh start" });
    await restarted.tick();
    expect(w.alerts.join("\n")).toMatch(/refused: does not replace the manifest last approved/);
    enable(HOSTED);
    await restarted.tick();
    // Back live with the same manifest; the refused item spent no nonce.
    const back = open({ size: "1", price: "0.0156" }, { nonce: 0 });
    await restarted.tick();
    expect(await w.waiting(back)).toBe(true);
  });

  it("refuses a version 1 enable and a version 1 disable: the manifest stays live", async () => {
    const s = await live();
    const v1 = (action: "enable" | "disable", nonce: string) => {
      const body = {
        version: 1,
        type: "strategy_registration",
        action,
        strategy: STRATEGY,
        subaccount: SUB,
        item_public_key: rawHex(itemKey),
        config_hash: "ab".repeat(32),
        nonce,
        expires_at: expiry(),
      };
      const id = bodyHash(body);
      w.store.addRegistration(id, body, passkey.approve(id));
    };
    v1("enable", "e1".repeat(16));
    v1("disable", "d1".repeat(16));
    await s.tick();
    const retired = "refused: version 1 is retired: a strategy is registered by its manifest";
    expect(w.alerts.filter((a) => a.includes(retired))).toHaveLength(2);
    const big = open({ size: "6" });
    const ok = open({ size: "1" });
    await s.tick();
    expect(detail(big)).toBe("size 6 exceeds 5");
    expect(await w.waiting(ok)).toBe(true);
  });

  it("refuses a version 1 item as retired, with a receipt saying so", async () => {
    const s = await live();
    const body = {
      version: 1,
      type: "item",
      strategy: STRATEGY,
      nonce: 0,
      expires_at: "2026-12-08T09:30:00Z",
      env: "demo",
      subaccount: SUB,
      action: { kind: "open", order: order({ size: "1" }) },
    } as ItemBody;
    const sealed = seal(body, itemKey);
    w.store.addItem(sealed);
    await s.tick();
    expect(w.statuses(sealed.id)).toEqual(["rejected"]);
    expect(detail(sealed.id)).toBe(RETIRED);
    // Refused before its nonce is checked: the strategy's next version 2 item still takes 0.
    const next = open({ size: "1" }, { nonce: 0 });
    await s.tick();
    expect(await w.waiting(next)).toBe(true);
  });
});
