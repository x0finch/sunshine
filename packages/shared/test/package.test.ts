import { describe, expect, it } from "vite-plus/test";
import {
  buttonsOf,
  declared,
  fundsOf,
  heard,
  keysOf,
  manifestIn,
  kindOf,
  paramsOf,
  readPackage,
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
  return declared(r.manifest);
};
const why = (edit: (m: any) => void): string => {
  const r = read(edit);
  return r.ok ? "" : r.problems.join("\n");
};
const SITE = "https://www.deribit.com/api/v2/public/ticker";
const trading = (m: any): void => {
  m.permissions.okx.access.push("trade");
  m.permissions.okx.why = "买卖期权";
};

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
    expect(Object.keys(paramsOf(m))).toEqual(["alert_iv"]);
    expect(buttonsOf(m)).toMatchObject({ look: { label: "马上检查" }, close: { danger: true } });
    expect(heard(m)).toEqual(["idea"]);
    expect(kindOf(m)).toBe("agent");
    expect(keysOf(m)).toEqual(["trade", "read"]);
    expect(fundsOf(m)).toEqual({ metric: "funds", coin: "BTC" });
    expect(fundsOf(manifest())).toBeNull();
  });
  it.each([
    ["a permission nobody knows", (v: any) => v.permissions.okx.access.push("withdraw"), "access"],
    ["no reason for one", (v: any) => delete v.permissions.okx.why, "why"],
    [
      "an address with a query",
      (v: any) => (v.permissions.web = { a: { url: `${SITE}?a=1`, why: "看" } }),
      "url",
    ],
    [
      "one that is not https",
      (v: any) => (v.permissions.web = { a: { url: "http://a.com/x", why: "看" } }),
      "url",
    ],
    [
      "a made-up moment",
      (v: any) => (v.permissions.web = { a: { url: SITE, query: { a: "{today}" }, why: "看" } }),
      "{now-30d}",
    ],
    [
      "a trader that fills in an outside address",
      (v: any) => {
        trading(v);
        v.permissions.web = { a: { url: SITE, vary: ["q"], why: "看" } };
      },
      "fills in nothing of an outside address",
    ],
    [
      "one that sees the account and does",
      (v: any) => {
        v.permissions.okx.access = ["account"];
        v.permissions.web = { a: { url: SITE, vary: ["q"], why: "看" } };
      },
      "fills in nothing of an outside address",
    ],
    ["a parameter without a default", (v: any) => delete v.state.alert_iv.default, "default"],
    [
      "one whose default is out of range",
      (v: any) => (v.state.alert_iv.default = 1),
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
      (v: any) => (v.actions.order_ended = { every: "1m" }),
      "the name is taken",
    ],
    [
      "a button the platform has",
      (v: any) => (v.actions.take_off = { label: "下线" }),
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
  ])("is refused with %s", (_, edit, says) => {
    expect(why(edit)).toContain(says);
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
  const web = (site: object) => (v: any) =>
    (v.permissions.web = { dvol: { url: SITE, why: "判断贵不贵", ...site } });
  it("is said to the owner in words, each with what it is held to and why", () => {
    const m = manifest((v) => {
      trading(v);
      v.permissions.okx.access.push("account");
      web({ query: { currency: "BTC", from: "{now-30d}" } })(v);
    });
    expect(permissionsOf(m)).toEqual([
      { says: "读 OKX 行情", more: [], why: "买卖期权" },
      { says: "能请你签订单", more: [], why: "买卖期权" },
      { says: "能看到你在 OKX 的账户", more: [], why: "买卖期权" },
      {
        says: `读 ${SITE}`,
        more: ["currency 固定为 BTC", "from 固定为 {now-30d}"],
        why: "判断贵不贵",
      },
    ]);
    expect(permissionsOf(manifest(web({ vary: ["q"] })))[1]!.more).toEqual(["q 由它自己填"]);
  });
  it("is told apart from what the version before could", () => {
    const before = manifest(web({ query: { currency: "BTC" } }));
    expect(added(before, before)).toEqual([]);
    expect(added(manifest(web({ query: { currency: "ETH" } })), before).map((p) => p.more)).toEqual(
      [["currency 固定为 ETH"]],
    );
    expect(added(manifest(), before)).toEqual([]);
    expect(added(manifest(trading), manifest()).map((p) => p.says)).toEqual(["能请你签订单"]);
  });
  it("gives the types its code is written against", () => {
    const types = typesOf(manifest(web({ vary: ["instrument_name"] })));
    expect(types).toContain("alert_iv: 55 | 65 | 75;");
    expect(types).toContain("okx: OkxReads;");
    expect(types).toContain('web: { dvol: WebSource<"instrument_name"> };');
    expect(types).not.toContain("order_ended");
  });
});

it("a manifest read as its file has it says the same as one that was checked", () => {
  const files = looker();
  const read = readPackage(files);
  expect(read.ok && manifestIn(JSON.parse(files["manifest.json"]!))).toEqual(
    read.ok && declared(read.manifest),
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
