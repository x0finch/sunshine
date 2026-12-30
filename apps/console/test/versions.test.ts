// A version under review: in a line what kind of change it is, and what its page is drawn from before
// it runs.
import { Manifest } from "@sunshine/strategy/package";
import type { VersionPage } from "@sunshine/shared/views";
import { describe, expect, it } from "vite-plus/test";
import { changeOf, drawnFrom } from "@/routes/versions.$id";
import { strategy, version } from "./made";

const CODE = "export const reducer = () => {};";
const page = (change: Partial<VersionPage> = {}): VersionPage => ({
  version: version(),
  files: { "strategy.ts": CODE, "manifest.json": "{}", "page.html": "<p>新</p>" },
  against: { id: "v1", files: { "strategy.ts": CODE, "manifest.json": "{}" } },
  ...{ steps: [], failed: "", reason: "", drafts: [] },
  ...change,
});

describe("what kind of change a version is", () => {
  it("the first of its package is said to be the first", () => {
    expect(changeOf(page({ against: null }))).toBe("这是第一个版本");
  });
  it("one whose trading code differs is said to change the trading code", () => {
    const files = { "strategy.ts": `${CODE}\n// more`, "manifest.json": "{}" };
    expect(changeOf(page({ files }))).toBe("改了交易代码");
  });
  it("one with the same trading code is said to change the manifest only", () => {
    const files = { "strategy.ts": CODE, "manifest.json": '{"name":"新"}' };
    expect(changeOf(page({ files }))).toBe("交易代码没有变，改了清单");
  });
  it("one the engine found to differ in its page alone is said to change what is shown only", () => {
    expect(changeOf(page({ version: version({ display: true }) }))).toBe(
      "只改了展示，交易代码和权限都没有变",
    );
  });
  it("is never called a change of display on the console's own comparison of the files", () => {
    // Only the page differs here, but the engine has not said so.
    expect(changeOf(page())).not.toContain("只改了展示");
  });
});

describe("what a version's page is drawn from before it runs", () => {
  const manifest = Manifest.parse({
    ...{ id: "trader", name: "试单", use: [] },
    state: {
      size: { label: "大小", default: 1, options: [1, 2, 3], edit: "owner" },
      status: { label: "现状" },
    },
    actions: { tick: { every: "30s" } },
  });
  const samples = (...made: { name: string; state: object }[]) => ({
    "samples.json": JSON.stringify(made),
  });
  const working = strategy({ report: { status: "holding", size: 9 }, params: { size: 3 } });

  it("is what the strategy has now, with the owner's own settings over what it reports", () => {
    expect(drawnFrom({}, manifest, working)).toEqual([
      ["real", "真实数据", { size: 3, status: "holding" }],
    ]);
  });
  it("has a setting at its default where the strategy has none yet", () => {
    const earlier = strategy({ report: { status: "flat" }, params: {} });
    expect(drawnFrom({}, manifest, earlier)[0]![2]).toEqual({ size: 1, status: "flat" });
  });
  it("is each state its author made up, named as an example, over the defaults", () => {
    const files = samples(
      { name: "持仓中", state: { status: "holding" } },
      { name: "加了仓", state: { status: "holding", size: 2 } },
    );
    expect(drawnFrom(files, manifest)).toEqual([
      ["sample 0", "示例：持仓中", { size: 1, status: "holding" }],
      ["sample 1", "示例：加了仓", { size: 2, status: "holding" }],
    ]);
  });
  it("has the real one first, then the examples", () => {
    const files = samples({ name: "空仓", state: { status: "flat" } });
    const names = drawnFrom(files, manifest, working).map(([, name]) => name);
    expect(names).toEqual(["真实数据", "示例：空仓"]);
  });
  it("is not the parameters alone of a strategy that never worked", () => {
    const never = strategy({ report: {}, params: { size: 2 } });
    expect(drawnFrom({}, manifest, never)).toEqual([]);
  });
  it("is nothing where the examples cannot be read", () => {
    expect(drawnFrom({ "samples.json": "{not json" }, manifest)).toEqual([]);
    expect(drawnFrom({ "samples.json": '{"name":"x"}' }, manifest)).toEqual([]);
  });
});
