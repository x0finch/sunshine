// B7: what the signer's own bot sends, and that sending never touches the order path.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { clientOrderId } from "../src/codec.ts";
import { shortCode } from "../src/shortcode.ts";
import type { Signer } from "../src/signer.ts";
import { Bot } from "../src/telegram.ts";
import { HUMAN, order, passkey, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

let w: World;
let s: Signer;
beforeEach(async () => {
  w = await world();
  s = w.signer();
  await s.start();
});

const sent = async () => {
  await w.bot.idle();
  return w.telegram.sent();
};

describe("the approval digest", () => {
  it("is one sentence per waiting item: what the strategy sends, then nonce and short code; no link without the console's URL", async () => {
    const id = w.open();
    await s.tick();
    expect(await sent()).toEqual([
      `SmaStrike-001 卖出 BTC-USD-261218-92000-P 12 张，价格 0.0155（模拟盘 · #1 ${shortCode(id)} · 待批准）`,
    ]);
  });

  it("links to the console page where the human approves that order, when the console is known", async () => {
    const linked = w.signer({ consoleUrl: "https://sunshine-console.fly.dev" });
    await linked.start();
    const id = w.open();
    await linked.tick();
    expect((await sent()).at(-1)).toBe(
      `SmaStrike-001 卖出 BTC-USD-261218-92000-P 12 张，价格 0.0155（模拟盘 · #1 ${shortCode(id)} · 待批准）\n` +
        `在控制台批准：https://sunshine-console.fly.dev/approve/${id}`,
    );
  });

  it("says a close is one", async () => {
    w.venue.positions.set("BTC-USD-261218-92000-P", "-3");
    const id = w.submit({ kind: "close", order: order({ side: "buy", size: "3", price: "0.02" }) });
    await s.tick();
    expect((await sent()).at(-1)).toBe(
      `SmaStrike-001 平仓，买入 BTC-USD-261218-92000-P 3 张，价格 0.02（模拟盘 · #1 ${shortCode(id)} · 待批准）`,
    );
  });

  it("names the parent of a reprice by its short code", async () => {
    const open = w.open();
    w.approve(open);
    await s.tick();
    const reprice = w.submit({ kind: "reprice", parent: open, price: "0.0156" });
    await s.tick();
    expect((await sent()).at(-1)).toBe(
      `SmaStrike-001 改价 BTC-USD-261218-92000-P 卖出单至 0.0156，原单 ${shortCode(open)}（模拟盘 · #2 ${shortCode(reprice)} · 待批准）`,
    );
  });

  it("is not sent for a refused item or a cancel, and not again after a restart", async () => {
    const waiting = w.open();
    const refused = w.submit({ kind: "close", order: order({ side: "buy" }) });
    await s.tick();
    w.submit({ kind: "cancel", parent: waiting });
    await s.tick();
    const again = w.signer();
    await again.start();
    await again.tick();
    const digests = (await sent()).filter((t) => t.includes("待批准"));
    expect(digests).toHaveLength(1);
    expect(digests[0]).toContain(shortCode(waiting));
    expect(w.statuses(refused)).toEqual(["rejected"]);
  });
});

describe("one line for an item that ends without an approval", () => {
  it("refused at the first check, with the reason and its short code", async () => {
    const id = w.submit({ kind: "close", order: order({ side: "buy" }) });
    await s.tick();
    expect(await sent()).toEqual([
      `#1 ${shortCode(id)}\n已拒绝：a close must reduce a position: the venue holds 0 in BTC-USD-261218-92000-P`,
    ]);
  });

  it("refused before its signature was checked: no nonce, only the code of its id", async () => {
    const id = w.open();
    w.store.items.at(-1)!.record = { ...(w.store.items.at(-1)!.record as object), signature: "x" };
    await s.tick();
    expect((await sent())[0]).toMatch(new RegExp(`^${shortCode(id)}\\n已拒绝：`));
  });

  it("expired unapproved, or withdrawn by the strategy", async () => {
    const expiring = w.submit(
      { kind: "open", order: order() },
      { expires_at: "2026-12-08T09:01:00Z" },
    );
    const withdrawn = w.open({ price: "0.0156" });
    await s.tick();
    w.submit({ kind: "cancel", parent: withdrawn });
    w.clock.now = new Date("2026-12-08T09:02:00Z");
    await s.tick();
    const lines = (await sent()).filter((t) => !t.includes("待批准"));
    expect(lines).toEqual([
      `#2 ${shortCode(withdrawn)}\n策略已撤回，未下单`,
      `#1 ${shortCode(expiring)}\n已过期，未下单`,
    ]);
  });

  it("an approval the venue's position no longer covers: refused, with the reason", async () => {
    w.venue.positions.set("BTC-USD-261218-92000-P", "-12");
    const id = w.submit({ kind: "close", order: order({ side: "buy" }) });
    await s.tick();
    w.venue.positions.set("BTC-USD-261218-92000-P", "0");
    w.approve(id);
    await s.tick();
    expect((await sent()).at(-1)).toMatch(
      new RegExp(`^#1 ${shortCode(id)}\\n已拒绝：a close must reduce a position`),
    );
  });
});

describe("the approval confirmation", () => {
  it("is one per accepted item, with the digest's first line and the two buttons", async () => {
    const id = w.open();
    await s.tick();
    w.approve(id);
    await s.tick();
    await w.bot.idle();
    const confirmations = w.telegram.calls.filter((c) => c.params.reply_markup !== undefined);
    expect(confirmations).toHaveLength(1);
    expect(String(confirmations[0]?.params.text)).toBe(
      `#1 ${shortCode(id)}\n已批准。0 秒后下单，可撤销或立即下单。`,
    );
    expect(w.telegram.buttons(2).map((b) => b.text)).toEqual(["撤销批准", "立即下单"]);
  });

  it("is not sent for an approval that fails verification, which is an alert instead", async () => {
    const id = w.open();
    await s.tick();
    w.store.addApproval(id, passkey.approve("ff".repeat(32)));
    await s.tick();
    await w.bot.idle();
    expect(w.telegram.calls.filter((c) => c.params.reply_markup !== undefined)).toEqual([]);
    expect(w.alerts).toEqual([`approval for ${id} failed verification`]);
    expect(await w.waiting(id)).toBe(true);
  });

  it("is edited to its outcome when placed, which takes its buttons away", async () => {
    const id = w.open();
    w.approve(id);
    await s.tick();
    await w.bot.idle();
    expect(w.telegram.edits()).toEqual([{ messageId: 2, text: `#1 ${shortCode(id)}\n已下单` }]);
    const edit = w.telegram.calls.find((c) => c.method === "editMessageText");
    expect(edit?.params.reply_markup).toBeUndefined();
  });

  it("sends nothing for working, fills, filled or canceled", async () => {
    const id = w.open();
    w.approve(id);
    await s.tick();
    w.venue.fill(clientOrderId(id), "5", false);
    await s.tick();
    w.venue.fill(clientOrderId(id), "12", true);
    await s.tick();
    await w.bot.idle();
    expect(w.statuses(id)).toEqual(["accepted", "sent", "working", "filled"]);
    expect(w.telegram.calls.map((c) => c.method)).toEqual([
      "sendMessage",
      "sendMessage",
      "editMessageText",
    ]);
  });
});

describe("sending is off the order path", () => {
  it("an order is still placed when every Telegram call throws", async () => {
    w.telegram.mode = "throw";
    const id = w.open();
    w.approve(id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
  });

  it("an order is still placed when Telegram never answers", async () => {
    w.telegram.mode = "hang";
    const id = w.open();
    await s.tick();
    w.approve(id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    expect(w.venue.placed()).toHaveLength(1);
  });

  it("gives up on a call that hangs, so later messages still go out", async () => {
    const lines: string[] = [];
    const bot = new Bot({
      transport: w.telegram.transport,
      chatId: String(HUMAN.chat),
      userId: String(HUMAN.user),
      now: () => w.clock.now,
      log: (l) => lines.push(l),
      sendTimeoutMs: 20,
    });
    w.telegram.mode = "hang";
    bot.send("first");
    await bot.idle();
    w.telegram.mode = "ok";
    bot.send("second");
    await bot.idle();
    expect(w.telegram.sent()).toEqual(["first", "second"]);
    expect(lines).toEqual(["telegram sendMessage failed: no answer in 20 ms"]);
  });
});

describe("a flood of bad records", () => {
  it("sends at most 5 refusal lines a minute, then one line with how many more", async () => {
    for (let i = 0; i < 20; i++) w.store.addItem({ junk: i });
    await s.tick();
    expect(await sent()).toHaveLength(5);
    w.clock.now = new Date(w.clock.now.getTime() + 60_000);
    w.store.addItem({ junk: "late" });
    await s.tick();
    const lines = await sent();
    expect(lines.slice(5)).toEqual(["前一分钟另有 15 条记录被拒绝，未逐条发送。", lines[6]]);
    expect(lines[6]).toMatch(/^记录 21\n已拒绝：schema/);
  });

  it("fills the queue only so far: plain lines are dropped, buttons and their edits never", async () => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const calls: string[] = [];
    const lines: string[] = [];
    let first = true;
    const bot = new Bot({
      transport: async (method, params) => {
        if (first) {
          first = false;
          await gate;
        }
        calls.push(`${method} ${String(params.text)}`);
        return method === "sendMessage" ? { message_id: calls.length } : true;
      },
      chatId: String(HUMAN.chat),
      userId: String(HUMAN.user),
      now: () => w.clock.now,
      log: (l) => lines.push(l),
      sendTimeoutMs: 60_000,
    });
    for (let i = 0; i < 250; i++) bot.send(`line ${i}`);
    bot.confirm("ab".repeat(32), "with buttons");
    bot.settle("ab".repeat(32), "outcome");
    open();
    await bot.idle();
    expect(calls.filter((c) => c.startsWith("sendMessage line"))).toHaveLength(200);
    expect(calls.slice(-2)).toEqual(["sendMessage with buttons", "editMessageText outcome"]);
    expect(lines).toHaveLength(50);
    expect(lines[0]).toBe("telegram sendMessage dropped: 200 calls already queued");
  });
});

describe("alerts", () => {
  const bot = (lines: string[]) =>
    new Bot({
      transport: w.telegram.transport,
      chatId: String(HUMAN.chat),
      userId: String(HUMAN.user),
      now: () => w.clock.now,
      log: (l) => lines.push(l),
    });

  it("go to standard error every time and to Telegram at most once a minute for the same text", async () => {
    const lines: string[] = [];
    const b = bot(lines);
    b.alert("chain broken");
    b.alert("chain broken");
    b.alert("other");
    w.clock.now = new Date(w.clock.now.getTime() + 60_000);
    b.alert("chain broken");
    await b.idle();
    expect(lines).toEqual([
      "ALERT chain broken",
      "ALERT chain broken",
      "ALERT other",
      "ALERT chain broken",
    ]);
    expect(w.telegram.sent()).toEqual([
      "⚠️ 签名机警报：chain broken",
      "⚠️ 签名机警报：other",
      "⚠️ 签名机警报：chain broken",
    ]);
  });

  it("report a tap from the wrong chat or user at most once per sender an hour", async () => {
    const lines: string[] = [];
    const b = bot(lines);
    const stranger = { chat: HUMAN.chat, user: 7 };
    for (let i = 0; i < 3; i++) w.telegram.press(`u:${"A".repeat(43)}`, stranger);
    await b.poll();
    w.clock.now = new Date(w.clock.now.getTime() + 30 * 60_000);
    w.telegram.press(`u:${"A".repeat(43)}`, stranger);
    await b.poll();
    w.telegram.press(`u:${"A".repeat(43)}`, { chat: 5, user: HUMAN.user });
    await b.poll();
    expect(lines).toEqual([
      `ALERT 来自未授权的聊天或用户的按键已忽略（chat ${HUMAN.chat} user 7）`,
      `ALERT 来自未授权的聊天或用户的按键已忽略（chat 5 user ${HUMAN.user}）`,
    ]);
    expect(b.takeTaps(() => true)).toEqual([]);
  });
});

describe("the short code", () => {
  const v = JSON.parse(
    readFileSync(new URL("../../../contracts/vectors/short_code.json", import.meta.url), "utf8"),
  ) as { cases: { id: string; short_code: string }[] };

  it("reproduces every shared vector", () => {
    for (const c of v.cases) expect(shortCode(c.id)).toBe(c.short_code);
  });
});
