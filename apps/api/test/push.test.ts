// What is pushed to the owner's phones, with stand-ins for Apple and Telegram alone.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { secretHash, toBase64Url } from "@sunshine/shared/bytes";
import { MACHINES, type MachineName } from "@sunshine/shared/machine";
import { afterAll, beforeAll, beforeEach, expect, it } from "vite-plus/test";
import { SoftPhone, type Pushed, type Shown } from "../../../packages/shared/test/phone.ts";
import type { Env } from "../src/env.ts";
import { tell } from "../src/tell.ts";
import { ORIGIN, post, setUp, start, sync, TELEGRAM, type Session, type Worker } from "./worker.ts";

let w: Worker;
let owner: Session;
let env: Env;
let answer = 201;
let telegramDown = false;
let told = 0;
const got: (Pushed & { path: string; headers: Record<string, unknown> })[] = [];
const outside = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on("data", (part: Buffer) => parts.push(part));
  request.on("end", () => {
    if (request.url!.startsWith("/bot")) {
      told++;
      return void response.writeHead(telegramDown ? 500 : 200).end("{}");
    }
    got.push({
      path: request.url!,
      headers: request.headers,
      authorization: request.headers.authorization!,
      body: Buffer.concat(parts).toString("base64"),
    });
    response.writeHead(answer).end();
  });
});
const db = () => w.db as unknown as D1Database;
beforeAll(async () => {
  await new Promise<void>((up) => outside.listen(0, "127.0.0.1", up));
  const url = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
  w = await start(url, url);
  env = { ...TELEGRAM, ORIGIN, TELEGRAM_URL: url, PUSH_URL: url, DB: db() } as Env;
  owner = await setUp(w);
});
afterAll(async () => {
  await w.mf.dispose();
  outside.close();
});
beforeEach(async () => {
  for (const table of ["notices", "pushes", "phones"])
    await db().prepare(`DELETE FROM ${table}`).run();
  got.length = 0;
  told = 0;
  answer = 201;
  telegramDown = false;
});

interface On {
  phone: SoftPhone;
  given: Record<string, unknown>;
  read: (p: Pushed) => Shown["notification"];
}
async function phone(): Promise<On> {
  const phone = new SoftPhone();
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])) as CryptoKeyPair;
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  const public_key = toBase64Url(new Uint8Array(raw as ArrayBuffer));
  const { d } = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const given = { endpoint: phone.endpoint, ...phone.keys, public_key, private_key: d };
  return { phone, given, read: (p) => phone.read(p, public_key, ORIGIN).notification };
}
const ask = (path: string, value: unknown) => w.call(path, { ...post(value), as: owner });
async function turnedOn(): Promise<On> {
  const p = await phone();
  expect((await ask("/api/phones", p.given)).status).toBe(200);
  return p;
}
const listed = async () => (await (await w.call("/api/phones", { as: owner })).json()) as string[];
const states = async (table: "pushes" | "phones") =>
  (await db().prepare(`SELECT state FROM ${table} ORDER BY rowid`).all<{ state: string }>()).results
    .map((r) => r.state)
    .join(" ");
let rev = 0;
const notice = (more: object = {}, about: string | null = null) => ({
  rev: ++rev,
  kind: "notice",
  data: {
    ...{ id: `n${rev}`, topic: "order", asks: false, about, at: new Date().toISOString() },
    message: { tone: "note", what: "提醒", of: "", lines: [], quote: null, open: null, ...more },
  },
});
const waited = (ms: number) =>
  db()
    .prepare("UPDATE pushes SET due = strftime('%Y-%m-%dT%H:%M:%fZ', due, ?)")
    .bind(`-${ms / 1000} seconds`)
    .run();

it("an order to sign reaches the phone at once and leads to where it is signed", async () => {
  const p = await turnedOn();
  await sync(w, [
    notice({
      ...{ tone: "sign", of: "均线卖期权", what: "开仓待签名", lines: ["卖出 1 张"] },
      quote: { from: "策略的说明，平台没有核对", text: "波动率高" },
      open: { label: "去签名", path: "/orders/7?sign=true" },
    }),
  ]);
  await expect.poll(() => states("pushes")).toBe("sent");
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({
    path: new URL(p.phone.endpoint).pathname,
    headers: { "content-encoding": "aes128gcm", ttl: "3600", urgency: "high" },
  });
  expect(p.read(got[0]!)).toEqual({
    title: "均线卖期权 开仓待签名",
    body: "卖出 1 张\n策略的说明，平台没有核对：波动率高",
    navigate: `${ORIGIN}/orders/7?sign=true`,
    silent: false,
    app_badge: "0",
  });
  // Telegram has it as well.
  await expect.poll(() => told).toBe(1);
});

it("news without a page of its own leads to the notices, and comes without a sound", async () => {
  const p = await turnedOn();
  await sync(w, [notice({ tone: "good", what: "引擎连上了" })]);
  await expect.poll(() => got.length).toBe(1);
  expect(p.read(got[0]!)).toEqual({
    ...{ title: "引擎连上了", body: "", navigate: `${ORIGIN}/notices`, silent: true },
    app_badge: "0",
  });
});

it("words too long for a phone are cut, and what repeats is counted", async () => {
  const p = await turnedOn();
  const long = { quote: { from: "", text: "很长".repeat(3000) } };
  await sync(w, [notice(long, "same"), notice(long, "same")]);
  await expect.poll(async () => (await sync(w), got.length)).toBe(1);
  const { title, body } = p.read(got[0]!);
  expect(title).toBe("提醒（2 次）");
  expect(body).toBe(`${"很长".repeat(150)}…`);
});

it("every phone gets it, and one turned on later nothing from before", async () => {
  const both = [await turnedOn(), await turnedOn()];
  await sync(w, [notice()]);
  await expect.poll(async () => (await sync(w), states("pushes"))).toBe("sent sent");
  expect(got.map((g) => g.path).sort()).toEqual(
    both.map((p) => new URL(p.phone.endpoint).pathname).sort(),
  );
  await turnedOn();
  await tell(env);
  expect(got).toHaveLength(2);
});

it("Telegram out of reach holds up no push, and Apple out of reach no message", async () => {
  await turnedOn();
  telegramDown = true;
  await sync(w, [notice()]);
  await expect.poll(() => states("pushes")).toBe("sent");
  telegramDown = false;
  answer = 500;
  await sync(w, [notice()]);
  await expect.poll(() => told).toBe(2);
  await expect.poll(() => states("pushes")).toBe("sent waiting");
  // It is tried again, later.
  await tell(env);
  expect(got).toHaveLength(2);
  answer = 201;
  await waited(5_000);
  await tell(env);
  expect(await states("pushes")).toBe("sent sent");
  // The message Telegram would not take is not pushed again when Telegram takes it.
  await db().prepare("UPDATE notices SET due = '' WHERE state = 'retrying'").run();
  await tell(env);
  await tell(env);
  expect(told).toBe(3);
  expect(got).toHaveLength(3);
});

it("a push Apple never takes is given up", async () => {
  await turnedOn();
  answer = 500;
  await sync(w, [notice()]);
  await expect.poll(() => states("pushes")).toBe("waiting");
  for (let i = 0; i < 6; i++) {
    await waited(600_000);
    await tell(env);
  }
  expect(await states("pushes")).toBe("failed");
  expect(got).toHaveLength(4);
});

it("one whose sending was cut off is sent again", async () => {
  await turnedOn();
  await sync(w, [notice()]);
  await expect.poll(() => states("pushes")).toBe("sent");
  await db().prepare("UPDATE pushes SET state = 'sending', due = ''").run();
  await tell(env);
  expect(await states("pushes")).toBe("waiting");
  await waited(5_000);
  await tell(env);
  expect(await states("pushes")).toBe("sent");
  expect(got).toHaveLength(2);
});

it("a phone that is no more gets nothing further", async () => {
  await turnedOn();
  answer = 410;
  await sync(w, [notice()]);
  await expect.poll(() => states("pushes")).toBe("dropped");
  expect(await states("phones")).toBe("gone");
  expect(await listed()).toEqual([]);
  await sync(w, [notice()]);
  await expect.poll(() => told).toBe(2);
  expect(got).toHaveLength(1);
});

it("turned off, it gets not even what was on its way", async () => {
  const p = await turnedOn();
  const hash = await secretHash(p.phone.endpoint);
  expect(await listed()).toEqual([hash]);
  answer = 500;
  await sync(w, [notice()]);
  await expect.poll(() => states("pushes")).toBe("waiting");
  expect((await ask("/api/phones/off", { phone: hash })).status).toBe(200);
  expect(await listed()).toEqual([]);
  await waited(5_000);
  await tell(env);
  expect(await states("pushes")).toBe("dropped");
  expect(got).toHaveLength(1);
  // Off already is as good.
  expect((await ask("/api/phones/off", { phone: hash })).status).toBe(200);
});

it("the same phone turned on twice is one, and the sixth takes the place of the first", async () => {
  const first = await turnedOn();
  await ask("/api/phones", first.given);
  expect(await listed()).toHaveLength(1);
  expect(await states("phones")).toBe("off on");
  const more = [];
  for (let i = 0; i < 5; i++) more.push(await secretHash((await turnedOn()).phone.endpoint));
  expect((await listed()).sort()).toEqual(more.sort());
});

it("nothing is ever sent to an address that is not Apple's", async () => {
  const { given } = await phone();
  for (const endpoint of [
    "https://evil.test/x",
    "https://web.push.apple.com.evil.test/x",
    "https://web.push.apple.com@evil.test/x",
    "http://web.push.apple.com/x",
    "https://web.push.apple.com:8443/x",
  ]) {
    const r = await ask("/api/phones", { ...given, endpoint });
    expect([endpoint, r.status, await r.json()]).toEqual([
      endpoint,
      400,
      { error: "只能推送到苹果的设备" },
    ]);
  }
  expect((await ask("/api/phones", { ...given, auth: "short" })).status).toBe(400);
  expect(await listed()).toEqual([]);
});

it("above, phones and pushes took every turn they have", async () => {
  const { results } = await db()
    .prepare(
      "SELECT DISTINCT machine || ' ' || from_state || ' ' || event || ' ' || to_state turn FROM transitions WHERE machine IN ('phone', 'push')",
    )
    .all<{ turn: string }>();
  const defined = (["phone", "push"] as MachineName[]).flatMap((name) =>
    MACHINES[name].transitions.flatMap((t) =>
      t.from.map((from) => `${name} ${from} ${t.on} ${t.to ?? from}`),
    ),
  );
  expect(results.map((r) => r.turn).sort()).toEqual(defined.sort());
});
