import { describe, expect, it } from "vite-plus/test";
import { amount, daily, decimals, decimalsOf, hourly, hoursOf, together } from "../src/funds.ts";
import { painted } from "../src/chart.ts";
import { MACHINES, step, type MachineName } from "../src/machine.ts";
import { declared, keysOf, OldManifest, readPackage as readAny } from "../src/package.ts";
import { watcher } from "./samples.ts";

describe("a state machine", () => {
  for (const [name, m] of Object.entries(MACHINES)) {
    it(`${name}: every event from every state moves as defined or changes nothing`, () => {
      const guards = Object.fromEntries(
        m.transitions.flatMap((t) => (t.when ? [[t.when, true]] : [])),
      );
      for (const state of Object.keys(m.states))
        for (const event of Object.keys(m.events))
          for (const g of [{}, guards]) {
            const first = m.transitions.find(
              (t) => t.from.includes(state) && t.on === event && (!t.when || t.when in g),
            );
            expect(step(name as MachineName, state, event, g)?.state).toBe(
              first && (first.to ?? state),
            );
          }
    });
  }
  it("refuses an event it does not know", () => {
    expect(() => step("order", "waiting", "HOPE")).toThrow("no event HOPE");
  });
});

/** The page with a chart of its own, changed. */
const chart =
  (edit: (option: any) => void = () => {}) =>
  (v: any): void => {
    const data = { $state: "/report/points" };
    const option = { series: [{ type: "line", lineStyle: { color: "gain" }, data }] };
    edit(option);
    v.elements.iv = { type: "Chart", props: { title: "盈亏", option } };
  };
const SITE = "https://www.deribit.com/api/v2/public/ticker";
const open =
  (...urls: string[]) =>
  (v: any): void =>
    void Object.assign(v, { venue: "public", urls });

/** As the engine reads a version that was approved before there was the newer form. */
const readPackage = (files: Record<string, string>) => readAny(files, { old: true });

describe("a chart a strategy describes", () => {
  const paint = (name: string) => `<${name}>`;
  const series = [
    { type: "line", data: [{ value: [1, 2], name: "赚", label: { color: "gain" } }] },
  ];
  it("is drawn in the colours of the look, those reported with its figures included", () => {
    expect(painted({ series }, paint)).toEqual({
      series: [{ type: "line", data: [{ value: [1, 2], name: "赚", label: { color: "<gain>" } }] }],
    });
  });
  it.each([
    [
      "a colour that came with its figures",
      { series: [{ type: "line", color: "red" }] },
      "a colour",
    ],
    ["a picture that did", { series: [{ type: "line", symbol: "image://x" }] }, "no pictures"],
    [
      "what was never filled in",
      { series: [{ type: "line", data: { $state: "/x" } }] },
      "not filled",
    ],
    ["no series", { series: undefined }, "a list"],
  ])("is not drawn with %s", (_, option, why) => {
    expect(() => painted(option, paint)).toThrow(why);
  });
});

describe("a package of the older form", () => {
  it("is not taken as a new version", () => {
    const r = readAny(watcher());
    expect(r.ok ? "" : r.problems.join()).toContain("this is the older form");
  });
  it("may read whole public addresses instead of an exchange", () => {
    expect(change("manifest.json", open(SITE, "https://a.com/fng/"))).toMatchObject({ ok: true });
  });
  const change = (file: string, edit: (v: any) => void) => {
    const files = watcher();
    const v = JSON.parse(files[file]!);
    edit(v);
    return readPackage({ ...files, [file]: JSON.stringify(v) });
  };
  it("may draw a chart of its own, its figures still to come", () => {
    expect(change("ui.json", chart())).toMatchObject({ ok: true });
  });
  it("is taken when its three files agree", () => {
    expect(readPackage(watcher())).toMatchObject({ ok: true, manifest: { id: "vol-watch" } });
  });
  it.each([
    true,
    { $state: "/report/iv" },
    { $state: "/report/iv", gt: 50, not: true },
    [{ $state: "/own", eq: "high" }, { $state: "/opens" }],
    { $or: [{ $state: "/params/alert_iv", lte: 55 }, { $and: [{ $state: "/own", neq: "high" }] }] },
  ])("is taken when it shows something on the condition %j", (visible) => {
    expect(change("ui.json", (v) => (v.elements.iv.visible = visible)).ok).toBe(true);
  });
  it.each([
    [
      "a component the platform does not have",
      "ui.json",
      (v: any) => (v.elements.now.type = "Script"),
      "no component Script",
    ],
    [
      "a chart in a colour of its own",
      "ui.json",
      chart((o) => (o.series[0].lineStyle = { color: "#ff0000" })),
      "a colour is one of title",
    ],
    [
      "a chart with a picture from elsewhere",
      "ui.json",
      chart((o) => (o.series[0].symbol = "image://https://a.com/x.png")),
      "no pictures",
    ],
    [
      "a chart that writes HTML",
      "ui.json",
      chart((o) => (o.tooltip = { renderMode: "html" })),
      "tooltip.renderMode: not allowed",
    ],
    [
      "a chart with a link in it",
      "ui.json",
      chart((o) => (o.title = { link: "https://a.com" })),
      "option.title: only grid",
    ],
    [
      "a chart of a kind the platform does not draw",
      "ui.json",
      chart((o) => (o.series[0].type = "custom")),
      "series.0.type: one of line",
    ],
    [
      "a command it did not declare",
      "ui.json",
      (v: any) => (v.elements.go.props.command = "drain"),
      "command drain is not declared",
    ],
    [
      "a colour of its own",
      "ui.json",
      (v: any) => (v.elements.iv.props.color = "#ff0000"),
      "Unrecognized key",
    ],
    [
      "a place in a row there is not",
      "ui.json",
      (v: any) => {
        v.elements.go = { type: "Row", props: { justify: "right" } };
      },
      "ui.json go: justify",
    ],
    [
      "a condition that compares with a word there is not",
      "ui.json",
      (v: any) => (v.elements.iv.visible = { $state: "/report/iv", equals: 1 }),
      "ui.json elements.iv.visible",
    ],
    [
      "a condition on what there is not",
      "ui.json",
      (v: any) => (v.elements.iv.visible = { $state: "/reprot/iv" }),
      "ui.json elements.iv.visible",
    ],
    [
      "its funds shown twice",
      "ui.json",
      (v: any) => {
        v.elements.a = v.elements.b = { type: "Funds", props: { metric: "funds", coin: "BTC" } };
        v.elements.page.children.push("a", "b");
      },
      "more than one Funds",
    ],
    [
      "trades and no funds to show",
      "manifest.json",
      (v: any) => Object.assign(v, { kind: "code", keys: ["trade"] }),
      "shows its Funds",
    ],
    [
      "a page that contains itself",
      "ui.json",
      (v: any) => (v.elements.now.children = ["page"]),
      "used twice",
    ],
    [
      "a state it did not declare",
      "manifest.json",
      (v: any) => (v.states.initial = "lost"),
      "no state lost",
    ],
    [
      "a monitor that trades",
      "manifest.json",
      (v: any) => (v.keys = ["trade"]),
      "a monitor does not trade",
    ],
    [
      "an address with the venue okx",
      "manifest.json",
      (v: any) => (v.urls = [SITE]),
      "only the venue",
    ],
    ["the venue public with no address", "manifest.json", open(), "reads what is listed"],
    [
      "the venue public with a key",
      "manifest.json",
      (v: any) => Object.assign(v, { venue: "public", urls: [SITE], keys: ["read"] }),
      "takes no keys",
    ],
    ...[
      ...["http://a.com/x", "https://a.com/*", "https://*.a.com/x", "https://a.com/x?y=1", "/x"],
      ...["https://10.0.0.1/x", "https://localhost/x", "https://api.internal/x"],
      ...["https://a.com:81/x", "https://a@b.com/x", "https://a.com/x/../y", "https://A.com/x"],
    ].map((url): [string, string, (v: any) => void, string] => [
      `the address ${url}`,
      "manifest.json",
      open(url),
      "urls.0",
    ]),
    ["a key it could not have", "manifest.json", (v: any) => (v.keys = ["withdraw"]), "keys"],
    ["no word on keys", "manifest.json", (v: any) => delete v.keys, "keys"],
    [
      "a command named like the platform's",
      "manifest.json",
      (v: any) => (v.commands.start = v.commands.check),
      "command start is taken",
    ],
    [
      "a default out of range",
      "manifest.json",
      (v: any) => (v.params.alert_iv.default = 1),
      "default is out of range",
    ],
  ])("is refused with %s", (_, file, edit, why) => {
    const r = change(file, edit);
    expect(r.ok ? "" : r.problems.join("\n")).toContain(why);
  });
  it.each([
    [[], []],
    [["read"], ["read"]],
    // The platform looks its orders up, whether it reads the account itself or not.
    [["trade"], ["trade", "read"]],
    [
      ["read", "trade"],
      ["trade", "read"],
    ],
  ] as const)("that declares %j takes %j of the owner", (keys, needed) => {
    const m = OldManifest.parse({ ...JSON.parse(watcher()["manifest.json"]!), keys });
    expect(keysOf(declared(m))).toEqual([...needed]);
  });
  it("is refused with a file that is not part of it", () => {
    expect(readPackage({ ...watcher(), "strategy.py": "x" })).toMatchObject({ ok: false });
  });
});

describe("what a strategy has, day by day", () => {
  const said = [
    { day: "2026-12-18", value: 0.02 },
    { day: "2026-12-21", value: 0.03 },
  ];
  it("keeps a silent day at the figure before it and ends with what there is now", () => {
    expect(daily(said, 0.05, "2026-12-22", 4)).toEqual({
      list: [0.02, 0.02, 0.03, 0.05],
      before: 0.02,
    });
  });
  it("starts with the first day it said anything", () => {
    expect(daily(said, null, "2026-12-22", 30)).toEqual({
      list: [0.02, 0.02, 0.02, 0.03, 0.03],
      before: null,
    });
    expect(daily(undefined, null, "2026-12-22", 30)).toEqual({ list: [], before: null });
  });
  it("adds strategies up by the day, the younger from its first", () => {
    expect(together([[1, 2, 3], [10]])).toEqual([1, 2, 13]);
    expect(together([])).toEqual([]);
  });
  it("is a figure an hour too, a silent hour as the one before, each from its first", () => {
    const at = (time: string) => `2026-12-25T${time}:00.000Z`;
    const old = { at: [at("09:00"), at("10:00"), at("12:00")], value: [1, 2, 3] };
    const young = { at: [at("12:00")], value: [10] };
    const hours = hoursOf([old, young, undefined], Date.parse(at("13:40")));
    expect(hours.map((t) => new Date(t).getUTCHours())).toEqual([9, 10, 11, 12, 13]);
    expect(hourly(old, 5, hours)).toEqual([1, 2, 2, 3, 5]);
    expect(hourly(young, null, hours)).toEqual([10, 10]);
    expect(hourly(undefined, 7, hours)).toEqual([7]);
    expect(hourly(undefined, null, hours)).toEqual([]);
    expect(together([hourly(old, 5, hours), hourly(young, null, hours)])).toEqual([
      1, 2, 2, 13, 15,
    ]);
  });
  it("is written with as many figures as it takes to tell", () => {
    expect(amount(0.02048, decimals(0.02048))).toBe("0.02048");
    expect(amount(-0.00006, decimals(0.02048), "+")).toBe("−0.00006");
    expect(amount(1234.5, decimals(1234.5), "+")).toBe("+1,234.50");
    expect(amount(-12345678.9, 2)).toBe("−12,345,678.90");
    expect(amount(999.5, 2)).toBe("999.50");
    expect(amount(0.000001, decimals(0.02048), "+")).toBe("0");
  });
  it("a change is told in two figures at least, however little beside the whole", () => {
    const told = (n: number, funds: number) => amount(n, decimalsOf(n, funds));
    expect(told(-0.00015672, 1.01042)).toBe("−0.00016");
    expect(told(0.00639504, 1.01042)).toBe("0.0064");
    expect(told(0.25, 1.01042)).toBe("0.250");
    expect(told(12.5, 1234.5)).toBe("12.50");
    expect(told(0.00000001, 1.01042)).toBe("0.00000001");
    expect(told(0, 1.01042)).toBe("0");
  });
});
