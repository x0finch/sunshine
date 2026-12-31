// What reaches the owner's Telegram, with a stand-in for Telegram alone.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MACHINES } from "@sunshine/shared/machine";
import type { NoticeRecord } from "@sunshine/shared/records";
import { afterAll, beforeAll, beforeEach, expect, it } from "vite-plus/test";
import type { Env } from "../src/env.ts";
import { dbOf } from "../src/db.ts";
import { sweep } from "../src/state.ts";
import { tell } from "../src/tell.ts";
import { ORIGIN, setUp, start, sync, TELEGRAM, type Session, type Worker } from "./worker.ts";

let w: Worker;
let owner: Session;
let said: string[] = [];
let last: object = {};
let down = false;
const telegram = createServer((request, response) => {
  let body = "";
  request.on("data", (part) => (body += part));
  request.on("end", () => {
    const sent = JSON.parse(body) as { chat_id: string; text: string };
    last = sent;
    said.push(`${request.url} ${sent.chat_id} ${sent.text}`);
    response.writeHead(down ? 500 : 200).end("{}");
  });
});
let env: Env;
const d1 = () => w.db as unknown as D1Database;
const db = () => dbOf({ DB: d1() });
beforeAll(async () => {
  await new Promise<void>((up) => telegram.listen(0, "127.0.0.1", up));
  const url = `http://127.0.0.1:${(telegram.address() as AddressInfo).port}`;
  w = await start(url);
  env = { ...TELEGRAM, ORIGIN, TELEGRAM_URL: url, DB: d1() } as Env;
  owner = await setUp(w);
});
afterAll(async () => {
  await w.mf.dispose();
  telegram.close();
});
beforeEach(async () => {
  await d1().prepare("DELETE FROM notices").run();
  await d1().prepare("UPDATE engineLink SET state = 'online'").run();
  said = [];
  down = false;
});

const TO = "/botbot-token/sendMessage 1 ";
const NOTE = `${TO}ℹ️ `;
let rev = 0;
const notice = (text: string, about: string | null = null, more: object = {}) => ({
  rev: ++rev,
  kind: "notice",
  data: {
    ...{ id: `n${rev}`, topic: "alert", asks: false, about, at: at(0) },
    message: { tone: "note", what: text, of: "", lines: [], quote: null, open: null, ...more },
  },
});
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const shown = async () =>
  (await (await w.call("/api/notices", { as: owner })).json()) as NoticeRecord[];
const state = (id: string) =>
  d1().prepare("SELECT state FROM notices WHERE id = ?").bind(id).first<string>("state");
const waited = (ms: number) =>
  d1()
    .prepare("UPDATE notices SET due = strftime('%Y-%m-%dT%H:%M:%fZ', due, ?)")
    .bind(`-${ms / 1000} seconds`)
    .run();
/** The schedule, as Cloudflare runs it every minute. */
const minute = async () => {
  await sweep(db());
  await tell(env);
};
const silent = async () => {
  await d1().prepare("UPDATE engineLink SET lastSeen = ?").bind(at(-60_000)).run();
  await minute();
};

it("what the engine hands over reaches Telegram at once and is shown as sent", async () => {
  const one = notice("买入 BTC 看涨，已成交");
  await sync(w, [one]);
  await expect.poll(() => said).toEqual([`${NOTE}<b>买入 BTC 看涨，已成交</b>`]);
  await expect.poll(() => state(one.data.id)).toBe("sent");
  // The engine heard no answer and says it again.
  await sync(w, [one]);
  await sync(w);
  expect(said).toHaveLength(1);
  expect(await shown()).toMatchObject([{ id: one.data.id, state: "sent", count: 1 }]);
});

it("a message is laid out, with a button and the words of others apart", async () => {
  const quote = { from: "策略的说明，平台没有核对", text: "<b>低</b> & 便宜" };
  const open = { label: "去签名", path: "/orders/7?sign=true" };
  const lines = ["买入 BTC 看涨期权", "1 张"];
  await sync(w, [notice("开仓待签名", null, { tone: "sign", of: "试单", lines, quote, open })]);
  await expect.poll(() => said.length).toBe(1);
  expect(last).toEqual({
    chat_id: "1",
    text: `✍️ <b>试单 开仓待签名</b>
买入 BTC 看涨期权
1 张
<blockquote><i>策略的说明，平台没有核对</i>
&lt;b&gt;低&lt;/b&gt; &amp; 便宜</blockquote>`,
    parse_mode: "HTML",
    disable_notification: false,
    link_preview_options: { is_disabled: true },
    reply_markup: {
      inline_keyboard: [[{ text: "去签名", url: `${ORIGIN}/orders/7?sign=true` }]],
    },
  });
});

it("a version that waits for the owner comes under the mark of a review", async () => {
  await sync(w, [notice("新版本等你审核", null, { tone: "review", of: "试单" })]);
  await expect.poll(() => said).toEqual([`${TO}📝 <b>试单 新版本等你审核</b>`]);
});

it("what asks for a decision reaches Telegram like any other, and is no news in the console", async () => {
  const one = notice("开仓待签名", null, { tone: "sign", of: "试单" });
  await sync(w, [{ ...one, data: { ...one.data, asks: true } }]);
  await expect.poll(() => said).toEqual([`${TO}✍️ <b>试单 开仓待签名</b>`]);
  expect(await shown()).toEqual([]);
});

it("only what nobody has to act on comes without a sound", async () => {
  for (const [tone, quiet] of [
    ["review", false],
    ["bad", false],
    ["says", false],
    ["good", true],
    ["note", true],
  ] as const) {
    said = [];
    await sync(w, [notice(tone, null, { tone })]);
    await expect.poll(async () => (await sync(w), said.length)).toBe(1);
    expect(last).toMatchObject({ disable_notification: quiet });
  }
});

it("whose words they are is said also when there is nothing beneath", async () => {
  const quote = { from: "策略说的，平台没有核对", text: "" };
  await sync(w, [notice("停止开新仓", null, { tone: "says", of: "试单", quote })]);
  await expect
    .poll(() => said)
    .toEqual([
      `${TO}💬 <b>试单 停止开新仓</b>\n<blockquote><i>策略说的，平台没有核对</i></blockquote>`,
    ]);
});

it("long words of others are folded", async () => {
  await sync(w, [notice("长", null, { quote: { from: "claude 的说明", text: "很".repeat(300) } })]);
  await expect.poll(() => said[0]).toContain("<blockquote expandable>");
});

it("the same news twice is one message", async () => {
  await sync(w, [
    notice("试单 挂了", "down:trader"),
    notice("试单 挂了", "down:trader"),
    notice("试单 挂了", "down:trader"),
  ]);
  await expect.poll(async () => (await sync(w), said)).toEqual([`${NOTE}<b>试单 挂了（3 次）</b>`]);
  await expect.poll(shown).toMatchObject([{ state: "sent", count: 3 }]);
});

it("several messages arrive one after the other, in order", async () => {
  await sync(w, [notice("一"), notice("二"), notice("三")]);
  await expect
    .poll(async () => (await sync(w), said), { interval: 200 })
    .toEqual(["一", "二", "三"].map((t) => `${NOTE}<b>${t}</b>`));
});

it("Telegram out of reach is shown, and the message arrives later", async () => {
  down = true;
  const one = notice("提醒");
  await sync(w, [one]);
  await expect.poll(async () => (await shown())[0]?.state).toBe("retrying");
  down = false;
  await minute();
  expect(said).toHaveLength(1);
  await waited(5_000);
  await minute();
  expect(said).toHaveLength(2);
  expect((await shown())[0]?.state).toBe("sent");
});

it("a message Telegram never takes is given up and shown so", async () => {
  down = true;
  const one = notice("提醒");
  await sync(w, [one]);
  await expect.poll(() => state(one.data.id)).toBe("retrying");
  for (let i = 0; i < 8; i++) {
    await waited(600_000);
    await minute();
  }
  expect(said).toHaveLength(6);
  expect((await shown())[0]?.state).toBe("failed");
});

it("two calls at once send a message once", async () => {
  await sync(w);
  await d1()
    .prepare(
      "INSERT INTO notices (id, topic, asks, text, state, at, due) VALUES ('x', 'alert', 0, '一次', 'pending', ?1, ?1)",
    )
    .bind(at(0))
    .run();
  await Promise.all([tell(env), tell(env), tell(env)]);
  expect(said).toEqual([`${NOTE}<b>一次</b>`]);
});

it("one whose sending was cut off is sent again", async () => {
  await d1()
    .prepare(
      "INSERT INTO notices (id, topic, asks, text, state, at, due) VALUES ('cut', 'alert', 0, '断了', 'sending', ?1, ?1)",
    )
    .bind(at(0))
    .run();
  await minute();
  expect(await state("cut")).toBe("retrying");
  await waited(5_000);
  await minute();
  expect(said).toEqual([`${NOTE}<b>断了</b>`]);
});

it("an engine that sent its message itself is not echoed", async () => {
  const data = { ...{ id: "old", topic: "order", asks: false, about: null }, at: at(0) };
  const text = "旧的，已成交 https://console.sunshine.test/orders/7";
  await sync(w, [{ rev: ++rev, kind: "notice", data: { ...data, text, state: "retrying" } }]);
  await sync(w);
  await minute();
  expect(said).toEqual([]);
  expect(await shown()).toMatchObject([
    { message: { what: "旧的，已成交", open: { path: "/orders/7" } }, state: "sent" },
  ]);
});

it("the owner hears that the engine is gone, and that it is back", async () => {
  await silent();
  // Nothing yet: a release restarts it too.
  expect(said).toEqual([]);
  expect(await shown()).toEqual([]);
  await waited(90_000);
  await minute();
  expect(said).toEqual([
    `${TO}⚠️ <b>引擎离线了</b>\n已经几分钟没有消息\n恢复之前，你的签名送不到它那里\n它一恢复就告诉你`,
  ]);
  await minute();
  expect(said).toHaveLength(1);
  await sync(w);
  await expect.poll(() => said.slice(1)).toEqual([`${TO}✅ <b>引擎连上了</b>`]);
  expect(await shown()).toHaveLength(2);
});

it("an engine back within a moment is no news at all", async () => {
  await silent();
  await sync(w);
  await waited(90_000);
  await minute();
  await minute();
  expect(said).toEqual([]);
  expect(await shown()).toEqual([]);
});

it("above, a message took every turn it has", async () => {
  const { results } = await d1()
    .prepare(
      "SELECT DISTINCT fromState || ' ' || event || ' ' || toState turn FROM transitions WHERE machine = 'notice'",
    )
    .all<{ turn: string }>();
  const defined = MACHINES.notice!.transitions.flatMap((t) =>
    t.from.map((from) => `${from} ${t.on} ${t.to ?? from}`),
  );
  expect(results.map((r) => r.turn).sort()).toEqual(defined.sort());
});
