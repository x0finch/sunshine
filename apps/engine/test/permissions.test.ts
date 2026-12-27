// What a strategy may read and where the engine goes for it.
import { expect, test } from "bun:test";
import {
  CAPABILITIES,
  methodsOf,
  type Exchange,
  type Permissions,
} from "@sunshine/shared/capabilities";
import { capabilitiesFor, type Capabilities } from "../src/capabilities.ts";
import { isPublic, MAX_ANSWER, type Exchange as Client, type Web } from "../src/client.ts";
import { MOST_READS } from "../src/runs.ts";
import { doer, play, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const SITE = "https://example.com/api/v5/market/index-tickers";
const okx = (...access: string[]): Json => ({ okx: { access, why: "试" } });
const web = (site: Json): Json => ({ web: { site: { url: SITE, why: "试", ...site } } });
/** What one look gives, once it was put on with these permissions. */
async function looked(s: Stage, permissions: Json, look: string): Promise<string> {
  await s.put(doer({ permissions, look }));
  const before = s.front.log.length;
  await s.press("look");
  return s.until(() => s.front.log.slice(before).find((l) => /^(got|refused) /.test(l)));
}

play("it reads of OKX what its manifest says and nothing else", async (s) => {
  await s.open();
  s.okx.spot = 98_765;
  const ticker = `ctx.okx.get("/api/v5/market/index-tickers", { instId: "BTC-USD" })[0].idxPx`;
  const held = `ctx.okx.get("/api/v5/account/positions").length`;
  expect(await looked(s, okx("market"), ticker)).toBe('got "98765"');
  expect(await looked(s, okx("market"), held)).toContain("它没有声明要看账户");
  expect(await looked(s, okx("market"), `Object.keys(ctx.okx)`)).toBe('got ["get"]');
  expect(await looked(s, okx("account"), held)).toBe("got 0");
  expect(await looked(s, okx("account"), ticker)).toContain("它没有声明要读行情");
  for (const path of [
    ...["/api/v5/asset/deposit-address", "/api/v5/account/subaccount/balances"],
    ...["/api/v5/market/../account/positions", "/api/v5/account/positions?a=1"],
    ...["/api/v5/market//ticker", "/api/v5/market/%2e%2e/account/balance", "https://a.com/x"],
  ])
    expect(await looked(s, okx("market", "account"), `ctx.okx.get("${path}")`)).toMatch(
      /not allowed|没有声明/,
    );
  // What went wrong is no empty account.
  s.okx.account_code = "50013";
  expect(await looked(s, okx("account"), held)).toContain("refused OKX 没有给出数据：50013");
});

test("whatever a manifest may be granted, the engine does", () => {
  const site = { url: SITE, query: {}, vary: [], why: "试" };
  const access: Exchange["access"] = ["market", "account", "trade"];
  const all: Required<Permissions> = { okx: { access, why: "试" }, web: { site } };
  const engine = capabilitiesFor(() => ({}) as Client, {} as Web);
  for (const [id, of] of Object.entries(engine)) {
    expect(Object.keys(of)).toEqual(["scope", "keys", "methods"]);
    expect(of.keys !== null).toBe(CAPABILITIES[id as keyof typeof CAPABILITIES].spec.keyed);
  }
  expect(Object.keys(engine)).toEqual(Object.keys(CAPABILITIES));
  const methods = methodsOf(all);
  expect(methods.map((m) => m.path.join("."))).toEqual([
    "okx.get",
    "okx.propose",
    "okx.follow",
    "web.site.get",
  ]);
  for (const { of, name, path } of methods) {
    const method = Object.entries(engine[of].methods).find(([n]) => n === name)![1];
    expect([path, ...Object.keys(method)]).toEqual([path, "input", "output", "execute"]);
  }
});

// Held by the compiler: `vp check` fails where one of these would compile.
test("a capability that is not whole does not compile", () => {
  const engine = capabilitiesFor(() => ({}) as Client, {} as Web);
  const { okx, web } = engine;
  // @ts-expect-error one is missing
  ({ okx }) satisfies Capabilities;
  // @ts-expect-error a method is missing
  ({ okx: { ...okx, methods: { get: okx.methods.get } }, web }) satisfies Capabilities;
  // @ts-expect-error it opens with the owner's keys and says nothing of them
  ({ okx: { ...okx, keys: null }, web }) satisfies Capabilities;
  const { propose } = okx.methods;
  // @ts-expect-error what it is called with is something else
  propose.execute satisfies (input: [number], use: never) => unknown;
  // @ts-expect-error it gives back the order's id
  propose.execute satisfies (...given: never) => Promise<number>;
  // @ts-expect-error no such permission
  ({ okx: { access: ["withdraw"], why: "试" } }) satisfies Permissions;
  expect(Object.keys(engine)).toHaveLength(2);
});

play("code that goes around ctx is refused what its manifest does not say", async (s) => {
  await s.open();
  const at = (...given: unknown[]): string =>
    `require("./wire.ts").ask(${given.map((g) => JSON.stringify(g)).join(", ")})`;
  const market = okx("market");
  const order = ["use", ["okx", "propose"], ["open", {}, "试", 10]];
  expect(await looked(s, market, at(...order))).toContain("它的 manifest 没有写要用");
  expect(await looked(s, market, at("use", ["okx", "follow"], ["1001"]))).toContain("没有写要用");
  for (const path of [["web", "site", "get"], ["okx", "constructor"], ["okx"], "okx.get", null])
    expect(await looked(s, market, at("use", path, []))).toContain("它的 manifest 没有写要用");
  const account = at("use", ["okx", "get"], ["/api/v5/account/positions", null]);
  expect(await looked(s, market, account)).toContain("它没有声明要看账户");
  expect(await looked(s, market, at("use", ["okx", "get"], [1]))).toContain("refused ctx.okx.get");
});

play("a site may have any name", async (s) => {
  await s.open();
  const site = { url: SITE, query: { instId: "BTC-USD" }, why: "试" };
  const look = `ctx.web.constructor.get().data.length`;
  expect(await looked(s, { web: { constructor: site } }, look)).toBe("got 1");
});

play(
  "a parameter the engine fills in is the time, and the code's own only where it says so",
  async (s) => {
    await s.open();
    const asked: string[] = [];
    s.http = (url, init) => {
      asked.push(String(url));
      return fetch(url, init);
    };
    await s.crash();
    await s.up();
    const query = { instId: "BTC-USD", from: "{now-30d}", to: "{now}" };
    expect(await looked(s, web({ query }), `ctx.web.site.get().data.length`)).toBe("got 1");
    const sent = new URL(asked.find((u) => u.includes("from="))!).searchParams;
    expect(Number(sent.get("to")) - Number(sent.get("from"))).toBe(30 * 86_400_000);
    expect(Math.abs(Number(sent.get("to")) - Date.now())).toBeLessThan(60_000);
    const own = `ctx.web.site.get({ instId: "ETH-USD" }).data.length`;
    expect(await looked(s, web({ query }), own)).toContain("site 没有写 instId 可以由代码填");
    expect(await looked(s, web({ vary: ["instId"] }), own)).toBe("got 1");
  },
);

play("one that ever saw the account never fills in an outside address again", async (s) => {
  await s.open();
  await s.put(doer({ permissions: okx("account") }));
  await s.put(doer({ permissions: web({}) }));
  const next = await s.submit(doer({ permissions: web({ vary: ["instId"] }) }));
  expect((await s.approve(next)).text).toContain("它以前的版本能看账户或下单");
});

play(
  "a public name that leads inside is not followed, and an outside one is asked where it was found",
  async (s) => {
    const asked: [string, Json][] = [];
    const places: Record<string, string[]> = {
      "good.example.org": ["93.184.215.14", "2606:2800:21f:cb07::1"],
      "inner.example.org": ["10.0.0.5"],
      "mixed.example.org": ["93.184.215.14", "fdaa::3"],
    };
    s.find = (host) => Promise.resolve(places[host] ?? []);
    s.http = (url, init) => {
      if (!String(url).includes("/told")) return fetch(url, init);
      asked.push([String(url), init as Json]);
      return Promise.resolve(Response.json({ told: true }));
    };
    await s.open();
    const at = (host: string): Json => web({ url: `https://${host}/told` });
    const look = `ctx.web.site.get().told`;
    for (const host of ["inner.example.org", "mixed.example.org", "none.example.org"])
      expect(await looked(s, at(host), look)).toContain(`${host} 指向内部地址，不能读`);
    expect(asked).toEqual([]);
    expect(await looked(s, at("good.example.org"), look)).toBe("got true");
    const [[url, init]] = asked as [[string, Json]];
    expect(url).toBe("https://93.184.215.14/told");
    expect(init).toMatchObject({
      ...{ keepalive: false, redirect: "manual", tls: { serverName: "good.example.org" } },
      headers: { host: "good.example.org" },
    });
  },
);

play("an answer that is too long is cut off, and so is one that reads without end", async (s) => {
  s.http = (url, init) => {
    if (!String(url).includes("long=1")) return fetch(url, init);
    const part = new Uint8Array(1 << 20).fill(32);
    let parts = 0;
    return Promise.resolve(
      new Response(
        new ReadableStream({
          pull(c) {
            if (parts++ > MAX_ANSWER >> 19) c.close();
            else c.enqueue(part);
          },
        }),
      ),
    );
  };
  await s.open();
  expect(await looked(s, web({ query: { long: 1 } }), `ctx.web.site.get()`)).toBe(
    "refused more than 4 MB from example.com",
  );
  const often = `(() => { for (let n = 0; ; n++) try { ctx.web.site.get(); } catch (e) { return [n, e.message]; } })()`;
  expect(await looked(s, web({}), often)).toBe(
    `got [${MOST_READS - 1},"一分钟里最多读 ${MOST_READS} 次"]`,
  );
});

test("which addresses are the internet's", () => {
  for (const a of ["93.184.215.14", "1.1.1.1", "2606:4700:4700::1111"])
    expect([a, isPublic(a)]).toEqual([a, true]);
  for (const a of [
    ...["0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1"],
    ...["192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255"],
    ...["::", "::1", "fc00::1", "fdaa:0:1::3", "fe80::1", "ff02::1", "::ffff:10.0.0.1"],
    ...["64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "2001::1"],
  ])
    expect([a, isPublic(a)]).toEqual([a, false]);
});

play("one strategy reads the account and an outside address, and proposes on both", async (s) => {
  await s.open();
  const permissions = {
    ...okx("market", "account", "trade"),
    ...web({ query: { instId: "BTC-USD" } }),
  };
  const on = `{ look(state, action, ctx) {
    const held = ctx.okx.get("/api/v5/account/positions").length;
    const outside = ctx.web.site.get().data.length;
    if (held === 0 && outside === 1) ctx.okx.propose("open", order("buy", "1"), "两边都看过", 10);
  } }`;
  await s.put(doer({ permissions, on }));
  expect(await s.press("look")).toMatchObject({ ok: true, text: "已提出 #1001，还要你签名" });
  const order = await s.order("waiting");
  expect(order.why).toBe("两边都看过");
  expect(await s.sign(order)).toMatchObject({ ok: true });
  await s.order("filled");
});
