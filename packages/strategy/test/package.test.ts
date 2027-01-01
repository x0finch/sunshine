import { describe, expect, it } from "vite-plus/test";
import {
  buttonsOf,
  fundsOf,
  heard,
  keysOf,
  manifestIn,
  kindOf,
  paramsOf,
  readPackage,
  cronOfEvery,
  refreshes,
  samplesIn,
  settable,
  timedOf,
  unconvertible,
  type Manifest,
} from "../src/package.ts";
import { added, permissionsOf, typesOf } from "../src/permissions.ts";
import { MAX_PAGE_BYTES } from "../src/page.ts";
import { looker } from "./samples.ts";

const read = (edit: (m: any) => void = () => {}) => {
  const files = looker();
  const m = JSON.parse(files["manifest.json"]!);
  edit(m);
  return readPackage({ ...files, "manifest.json": JSON.stringify(m) });
};
const manifest = (edit?: (m: any) => void): Manifest => {
  const r = read(edit);
  if (!r.ok) throw new Error(r.problems.join("\n"));
  return r.manifest;
};
const why = (edit: (m: any) => void): string => {
  const r = read(edit);
  return r.ok ? "" : r.problems.join("\n");
};
const SITE = "https://www.deribit.com/api/v2/public/ticker";
const trading = (m: any): void => void m.use.push({ tool: "okx.proposeOrder", why: "买卖期权" });
const web =
  (fixed: object = {}, more: object = {}) =>
  (m: any): void =>
    void m.use.push({
      ...{ tool: "web.fetch", as: "dvol", fixed: { url: SITE, ...fixed }, why: "判断贵不贵" },
      ...more,
    });

describe("a package", () => {
  it("is read for what the engine does and what the owner sees", () => {
    const m = manifest((v) => {
      trading(v);
      v.state.funds = { label: "资金", unit: "BTC", history: true, overview: true };
      v.actions.idea = { from: "agent" };
      v.actions.close = {
        ...{ label: "平仓", danger: true },
        input: { size: { label: "数量", default: 1, min: 1, max: 50, step: 1 } },
      };
    });
    expect(Object.keys(paramsOf(m))).toEqual(["alertIv"]);
    expect(buttonsOf(m)).toMatchObject({ look: { label: "马上检查" }, close: { danger: true } });
    expect(heard(m)).toEqual(["idea"]);
    expect(kindOf(m)).toBe("agent");
    expect(keysOf(m)).toEqual(["trade", "read"]);
    expect(fundsOf(m)).toEqual({ metric: "funds", coin: "BTC" });
    expect(fundsOf(manifest())).toBeNull();
  });
  it.each([
    [
      "a tool nobody knows",
      (v: any) => (v.use[0].tool = "okx.withdraw"),
      "tool is one of okx.readMarket, okx.readAccount, okx.proposeOrder, okx.followOrder, web.fetch",
    ],
    ["no reason for one", (v: any) => delete v.use[0].why, "why"],
    ["a line said twice", (v: any) => v.use.push(v.use[0]), "ctx.okx.readMarket is there twice"],
    ["two of a name", (v: any) => (web()(v), web()(v)), "ctx.web.dvol is there twice"],
    ["an address with a query", web({ url: `${SITE}?a=1` }), "url"],
    ["one that is not https", web({ url: "http://a.com/x" }), "url"],
    ["an outside address without a name", web({}, { as: undefined }), "as"],
    ["a made-up moment", web({ a: "{today}" }), "{now-30d}"],
    ["a parameter that is no word", web({ "a b": 1 }), "a b is no name of a parameter"],
    ["one that is fixed and free", web({ a: 1 }, { free: ["a"] }), "a is in fixed and in free"],
    ["an address of its own choice", web({}, { free: ["url"] }), "always fixed"],
    [
      "a trader that fills in an outside address",
      (v: any) => (trading(v), web({}, { free: ["q"] })(v)),
      "fills in nothing of an outside address",
    ],
    [
      "one that sees the account and does",
      (v: any) => {
        v.use[0].tool = "okx.readAccount";
        web({}, { free: ["q"] })(v);
      },
      "fills in nothing of an outside address",
    ],
    ["a parameter without a default", (v: any) => delete v.state.alertIv.default, "default"],
    [
      "one whose default is out of range",
      (v: any) => (v.state.alertIv.default = 1),
      "default 不在范围里",
    ],
    [
      "four on the overview",
      (v: any) => {
        for (const n of ["a", "b", "c"]) v.state[n] = { label: n, overview: true };
      },
      "at most 3 fields",
    ],
    ["nothing that would call it", (v: any) => (v.actions = {}), "nothing would ever call"],
    [
      "an action the engine sends itself",
      (v: any) => (v.actions.orderEnded = { every: "1m" }),
      "the name is taken",
    ],
    [
      "a button the platform has",
      (v: any) => (v.actions.takeOff = { label: "下线" }),
      "the name is taken",
    ],
    [
      "an agent's button",
      (v: any) => (v.actions.idea = { from: "agent", label: "买" }),
      "不能同时是按钮",
    ],
    ["a time that is none", (v: any) => (v.actions.look = { at: "25:00" }), "UTC"],
    [
      "input for a clock",
      (v: any) => (v.actions.look.input = { n: { label: "数", default: 1 } }),
      "定时的 action 没有 input",
    ],
    ["a field there is not", (v: any) => (v.states = {}), "states"],
    // T4
    [
      "a minute there is not",
      (v: any) => (v.actions.look = { cron: "61 * * * *" }),
      "Invalid value for minute: 61",
    ],
    ["six fields", (v: any) => (v.actions.look = { cron: "0 * * * * *" }), "要写 5 段"],
    ["a day that never comes", (v: any) => (v.actions.look = { cron: "0 9 30 2 *" }), "永远不会到"],
    ["words for a cron", (v: any) => (v.actions.look = { cron: "每天九点" }), "要写 5 段"],
    [
      "a cron too long",
      (v: any) => (v.actions.look = { cron: `0 9 * * ${"1,".repeat(50)}1` }),
      "最多 100 个字符",
    ],
    ["an every no cron can say", (v: any) => (v.actions.look = { every: "30s" }), "换算不成 cron"],
    [
      "a cron beside every",
      (v: any) => (v.actions.look = { cron: "0 9 * * *", every: "1m" }),
      "只能写一个",
    ],
    [
      "refresh without a time",
      (v: any) => (v.actions.look = { label: "看", refresh: true }),
      "refresh",
    ],
  ])("is refused with %s", (_, edit, says) => {
    expect(why(edit)).toContain(says);
  });
  it("T7 turns an every of before into the cron it meant, where a cron can say it", () => {
    const cases: [string, string | null][] = [
      ["1m", "* * * * *"],
      ["5m", "*/5 * * * *"],
      ["15m", "*/15 * * * *"],
    ];
    cases.push(
      ["60m", "0 * * * *"],
      ["6h", "0 */6 * * *"],
      ["24h", "0 0 * * *"],
      ["1h", "0 * * * *"],
    );
    cases.push(
      ["30s", null],
      ["1s", null],
      ["7m", null],
      ["90s", null],
      ["5h", null],
      ["1440m", "0 0 * * *"],
    );
    for (const [said, cron] of cases) expect([said, cronOfEvery(said)]).toEqual([said, cron]);
    const m = manifestIn({
      id: "old",
      name: "旧",
      use: [],
      actions: { a: { every: "30s" }, b: { every: "1m" } },
    });
    expect(unconvertible(m)).toEqual([["a", "30s"]]);
  });
  it("T1 T2 T8 says when each timed action comes, which the strategy may set and what 刷新 sends", () => {
    const m = manifest((v) => {
      v.actions = {
        check: { title: "每日检查", cron: "7 9 * * *", refresh: true },
        watch: { title: "盯持仓", cron: null },
        daily: { at: "09:00" },
        tick: { every: "1m" },
        close: { label: "平仓" },
      };
    });
    expect(timedOf(m)).toEqual({
      check: { cron: "7 9 * * *" },
      watch: null,
      daily: { cron: "0 9 * * *" },
      tick: { cron: "* * * * *" },
    });
    expect(settable(m)).toEqual(["check", "watch"]);
    // Marked for it, and as before whatever comes every so often.
    expect(refreshes(m)).toEqual(["check", "tick"]);
    expect(m.actions.check!.title).toBe("每日检查");
    // Its code may set only those, and the types say so.
    expect(typesOf(m)).toContain("interface Timed {\n    check: {};\n    watch: {};\n  }");
    expect(typesOf(manifest())).not.toContain("Timed");
  });
  it.each([
    ["a colour of its own", `<p style="color: #ff0000">x</p>`, "line 2: a colour"],
    ["a colour by name", "<style>p { background: red }</style>", "a colour"],
    ["one in a script", `<script>el.style.color = "rgb(1, 2, 3)";</script>`, "a colour"],
    ["an outside address", `<img src="https://a.com/x.png">`, "an outside address"],
    ["a script from elsewhere", `<script src="x.js"></script>`, "a script from elsewhere"],
    ["code in an attribute", `<button onclick="go()">x</button>`, "code in an attribute"],
    ["a frame", "<iframe></iframe>", "does not allow"],
  ])("is refused with a page that has %s", (_, html, says) => {
    const r = readPackage({ ...looker(), "page.html": `<h2>好</h2>\n${html}` });
    expect(r.ok ? "" : r.problems.join("\n")).toContain(says);
  });
  it("may have a large page, and one that names the theme's colours", () => {
    const page = `<style>p { color: var(--gain); fill: none }</style><a href="#top">上</a><svg xmlns="http://www.w3.org/2000/svg"></svg>`;
    const of = (n: number) => readPackage({ ...looker(), "page.html": page + " ".repeat(n) });
    expect(of(MAX_PAGE_BYTES - page.length - 10)).toMatchObject({ ok: true });
    expect(of(MAX_PAGE_BYTES)).toMatchObject({ ok: false });
    expect(readPackage({ ...looker(), "strategy.ts": "//".repeat(70_000) })).toMatchObject({
      ok: false,
    });
  });
});

describe("what a package may do", () => {
  it("is said to the owner in words, each with what it is held to and why", () => {
    const m = manifest((v) => {
      trading(v);
      v.use.push({ tool: "okx.readAccount", why: "看持仓" });
      web({ currency: "BTC", from: "{now-30d}" })(v);
    });
    expect(permissionsOf(m)).toEqual([
      { says: "读 OKX 行情", changes: false, more: [], why: "看波动率" },
      // By the tool's own readOnlyHint: the page says of it that it does more than read.
      { says: "能请你签订单", changes: true, more: [], why: "买卖期权" },
      { says: "能看到你在 OKX 的账户", changes: false, more: [], why: "看持仓" },
      {
        says: `读 ${SITE}`,
        changes: false,
        more: ["currency 固定为 BTC", "from 固定为 {now-30d}"],
        why: "判断贵不贵",
      },
    ]);
    expect(permissionsOf(manifest(web({}, { free: ["q"] })))[1]!.more).toEqual(["q 由它自己填"]);
  });
  it("is told apart from what the version before could", () => {
    const before = manifest(web({ currency: "BTC" }));
    expect(added(before, before)).toEqual([]);
    expect(added(manifest(web({ currency: "ETH" })), before).map((p) => p.more)).toEqual([
      ["currency 固定为 ETH"],
    ]);
    expect(added(manifest(), before)).toEqual([]);
    expect(added(manifest(trading), manifest()).map((p) => p.says)).toEqual(["能请你签订单"]);
  });
  it("gives the types its code is written against", () => {
    const types = typesOf(manifest(web({}, { free: ["instrument_name"] })));
    expect(types).toContain("alertIv: 55 | 65 | 75;");
    // What a tool takes and gives is written from its own schemas.
    const flat = (text: string): string => text.replace(/\s+/g, " ");
    expect(flat(types)).toContain(
      "okx: { readMarket(input: { path: string; query?: { [name: string]: unknown } | null; }): Promise<unknown[]>; };",
    );
    expect(types).toContain(
      'web: {\n      dvol(given: Partial<Record<"instrument_name", string | number>>): Promise<unknown>;',
    );
    expect(types).not.toContain("import type");
    expect(types).not.toContain("orderEnded");
    // It has the tools it named and no other: none comes with another.
    const trader = flat(typesOf(manifest(trading)));
    expect(trader).toContain('side: "buy" | "sell";');
    expect(trader).toContain("}): Promise<{ orderId: string }>; };");
    expect(trader).not.toContain("followOrder");
  });
});

it("a manifest read as its file has it says the same as one that was checked", () => {
  const files = looker();
  const read = readPackage(files);
  expect(read.ok && manifestIn(JSON.parse(files["manifest.json"]!))).toEqual(
    read.ok && read.manifest,
  );
});

it("a manifest of a time with other rules has its name and may do nothing", () => {
  const old = { type: "strategy", id: "old-one", name: "旧策略", keys: ["trade"], venue: "okx" };
  const m = manifestIn(old);
  expect(m).toMatchObject({ id: "old-one", name: "旧策略", state: {}, actions: {} });
  expect([keysOf(m), permissionsOf(m), fundsOf(m)]).toEqual([[], [], null]);
  expect(manifestIn(null).name).toBe("");
  const r = readPackage({ ...looker(), "manifest.json": JSON.stringify(old) });
  expect(r.ok).toBe(false);
});

it("states its author made up come with it, and one that cannot be read is said", () => {
  const files = looker();
  const made = [{ name: "有持仓", state: { status: "holding", held: [1] } }];
  expect(readPackage({ ...files, "samples.json": JSON.stringify(made) }).ok).toBe(true);
  expect(samplesIn({ "samples.json": JSON.stringify(made) })).toEqual(made);
  expect(samplesIn(files)).toEqual([]);
  const wrong = readPackage({ ...files, "samples.json": '[{"name": "", "state": 1}]' });
  expect(wrong).toMatchObject({ ok: false, problems: [expect.stringContaining("samples.json")] });
  expect(samplesIn({ "samples.json": "{" })).toEqual([]);
});
