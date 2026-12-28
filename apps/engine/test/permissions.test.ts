// What a strategy may read and where the engine goes for it.
import { expect, test } from "bun:test";
import { granted, Permissions, SERVICES as SPECS } from "@sunshine/shared/services";
import { SERVICES } from "../src/services.ts";
import { isPublic, MAX_ANSWER } from "../src/door.ts";
import type { Lent, LentToOrder } from "../src/services/service.ts";
import { MOST_READS } from "../src/runs.ts";
import { doer, okx, play, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const SITE = "https://example.com/api/v5/market/index-tickers";
const web = (fixed: Json = {}, ...free: string[]): Json[] => [
  { tool: "web.fetch", as: "site", fixed: { url: SITE, ...fixed }, free, why: "试" },
];
/** What one look gives, once it was put on with these permissions. */
async function looked(s: Stage, permissions: Json[], look: string): Promise<string> {
  await s.put(doer({ permissions, look }));
  const before = s.front.log.length;
  await s.press("look");
  return s.until(() => s.front.log.slice(before).find((l) => /^(got|refused) /.test(l)));
}

play("it reads of OKX what its manifest says and nothing else", async (s) => {
  await s.open();
  s.okx.spot = 98_765;
  const tickers = "/api/v5/market/index-tickers";
  const positions = "/api/v5/account/positions";
  const ticker = `ctx.okx.readMarket({ path: "${tickers}", query: { instId: "BTC-USD" } })[0].idxPx`;
  const held = `ctx.okx.readAccount({ path: "${positions}" }).length`;
  expect(await looked(s, okx("readMarket"), ticker)).toBe('got "98765"');
  expect(await looked(s, okx("readMarket"), held)).toContain("readAccount is not a function");
  expect(await looked(s, okx("readMarket"), `Object.keys(ctx.okx)`)).toBe('got ["readMarket"]');
  expect(await looked(s, okx("readAccount"), held)).toBe("got 0");
  expect(await looked(s, okx("readAccount"), ticker)).toContain("readMarket is not a function");
  const both = okx("readMarket", "readAccount");
  // Neither does the other's work.
  expect(await looked(s, both, held.replace("readAccount", "readMarket"))).toContain(
    `readMarket 只读行情，不能读 ${positions}`,
  );
  expect(await looked(s, both, ticker.replace("readMarket", "readAccount"))).toContain(
    `readAccount 只读账户，不能读 ${tickers}`,
  );
  for (const path of [
    ...["/api/v5/asset/deposit-address", "/api/v5/account/subaccount/balances"],
    ...["/api/v5/market/../account/positions", "/api/v5/account/positions?a=1"],
    ...["/api/v5/market//ticker", "/api/v5/market/%2e%2e/account/balance", "https://a.com/x"],
  ])
    for (const tool of ["readMarket", "readAccount"])
      expect(await looked(s, both, `ctx.okx.${tool}({ path: "${path}" })`)).toContain("，不能读 ");
  // What went wrong is no empty account.
  s.okx.account_code = "50013";
  expect(await looked(s, okx("readAccount"), held)).toContain("refused OKX 没有给出数据：50013");
});

test("whatever a manifest may be granted, the engine does", () => {
  for (const [id, { secrets, tools }] of Object.entries(SPECS)) {
    const does = SERVICES[id as keyof typeof SERVICES];
    expect(Object.keys(does.tools)).toEqual(Object.keys(tools));
    expect(Object.keys(does.secrets).sort()).toEqual(Object.keys(secrets).sort());
    expect(does.signs === null).toBe(Object.keys(secrets).length === 0);
  }
  const all = Permissions.parse([...okx("readMarket", "readAccount", "proposeOrder"), ...web()]);
  expect(granted(all).map((g) => g.path.join("."))).toEqual([
    ...["okx.readMarket", "okx.readAccount", "okx.proposeOrder", "okx.followOrder", "web.site"],
  ]);
});

// Held by the compiler: `vp check` fails where one of these would compile.
test("a service that is not whole does not compile, and none can be handed a key", () => {
  const { okx, web } = SERVICES;
  type All = typeof SERVICES;
  // @ts-expect-error one is missing
  ({ okx }) satisfies All;
  const { readMarket } = okx.tools;
  // @ts-expect-error tools are missing
  ({ okx: { ...okx, tools: { readMarket } }, web }) satisfies All;
  // @ts-expect-error it takes the owner's keys and does not say how it signs
  ({ okx: { ...okx, signs: null }, web }) satisfies All;
  // @ts-expect-error a key it does not say how to check
  ({ okx: { ...okx, secrets: { read: okx.secrets.read } }, web }) satisfies All;
  // @ts-expect-error what it is called with is something else
  okx.tools.proposeOrder satisfies (input: number, on: never) => unknown;
  // @ts-expect-error it gives back the order's id
  okx.tools.proposeOrder satisfies (...given: never) => Promise<number>;
  type Okx = (typeof SPECS)["okx"]["secrets"];
  const touch = (_: unknown): void => {};
  const uses = (on: Lent<Okx>, order: LentToOrder<Okx>, site: Lent<{}>): void => {
    // @ts-expect-error the trade key signs nothing by itself
    void on.sign("trade", { path: "/", query: {} });
    // @ts-expect-error there is no way to a key
    touch(on.secret);
    // @ts-expect-error nor while an order goes on
    touch(order.secret);
    // @ts-expect-error a site is read without any
    touch(site.sign);
  };
  expect(uses).toBeFunction();
});

play("code that goes around ctx is refused what its manifest does not say", async (s) => {
  await s.open();
  const at = (...given: unknown[]): string =>
    `require("./wire.ts").ask(${given.map((g) => JSON.stringify(g)).join(", ")})`;
  const market = okx("readMarket");
  const order = ["use", ["okx", "proposeOrder"], { kind: "open", order: {}, why: "试" }];
  expect(await looked(s, market, at(...order))).toContain("它的 manifest 没有写要用");
  expect(await looked(s, market, at("use", ["okx", "followOrder"], { orderId: "1001" }))).toContain(
    "没有写要用",
  );
  for (const path of [["web", "site"], ["okx", "constructor"], ["okx"], "okx.readMarket", null])
    expect(await looked(s, market, at("use", path, {}))).toContain("它的 manifest 没有写要用");
  const account = at("use", ["okx", "readAccount"], { path: "/api/v5/account/positions" });
  expect(await looked(s, market, account)).toContain("它的 manifest 没有写要用");
  const wrong = at("use", ["okx", "readMarket"], { path: 1 });
  expect(await looked(s, market, wrong)).toContain("refused ctx.okx.readMarket");
});

play("a site may have any name", async (s) => {
  await s.open();
  const [site] = web({ instId: "BTC-USD" });
  const look = `ctx.web.constructor().data.length`;
  expect(await looked(s, [{ ...site, as: "constructor" }], look)).toBe("got 1");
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
    expect(await looked(s, web(query), `ctx.web.site().data.length`)).toBe("got 1");
    const sent = new URL(asked.find((u) => u.includes("from="))!).searchParams;
    expect(Number(sent.get("to")) - Number(sent.get("from"))).toBe(30 * 86_400_000);
    expect(Math.abs(Number(sent.get("to")) - Date.now())).toBeLessThan(60_000);
    const own = `ctx.web.site({ instId: "ETH-USD" }).data.length`;
    expect(await looked(s, web(query), own)).toContain("site 没有写 instId 可以由代码填");
    expect(await looked(s, web({}, "instId"), own)).toBe("got 1");
  },
);

play("one that ever saw the account never fills in an outside address again", async (s) => {
  await s.open();
  await s.put(doer({ permissions: okx("readAccount") }));
  await s.put(doer({ permissions: web() }));
  const next = await s.submit(doer({ permissions: web({}, "instId") }));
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
    const at = (host: string): Json[] => web({ url: `https://${host}/told` });
    const look = `ctx.web.site().told`;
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
  expect(await looked(s, web({ long: 1 }), `ctx.web.site()`)).toBe(
    "refused more than 4 MB from example.com",
  );
  const often = `(() => { for (let n = 0; ; n++) try { ctx.web.site(); } catch (e) { return [n, e.message]; } })()`;
  expect(await looked(s, web(), often)).toBe(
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
  const permissions = [
    ...okx("readMarket", "readAccount", "proposeOrder"),
    ...web({ instId: "BTC-USD" }),
  ];
  const on = `{ look(state, action, ctx) {
    const held = ctx.okx.readAccount({ path: "/api/v5/account/positions" }).length;
    const outside = ctx.web.site().data.length;
    if (held || outside !== 1) return;
    ctx.okx.proposeOrder({ kind: "open", order: order("buy", "1"), why: "两边都看过" });
  } }`;
  await s.put(doer({ permissions, on }));
  expect(await s.press("look")).toMatchObject({ ok: true, text: "已提出 #1001，还要你签名" });
  const order = await s.order("waiting");
  expect(order.why).toBe("两边都看过");
  expect(await s.sign(order)).toMatchObject({ ok: true });
  await s.order("filled");
});
