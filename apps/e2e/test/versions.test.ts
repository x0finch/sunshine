import { expect, it } from "vite-plus/test";
import { drill, eager } from "../src/drill.ts";
import { DESK, PHONE } from "../src/people.ts";

/** A strategy of the time before reducers, as the engine leaves one it can no longer run. */
const PAST = {
  manifest: { type: "strategy", id: "past", name: "以前的策略", kind: "code", keys: ["trade"] },
  record: {
    ...{ id: "past", name: "以前的策略", kind: "monitor", trades: false, state: "off" },
    ...{ opens: "open", health: "well", updatedAt: "", version: "past@1", trouble: "" },
    ...{ params: {}, report: {}, overview: [], funds: null, keys: {} },
  },
};
const past = (): Promise<string> => {
  const files = { "strategy.ts": "export class Strategy {}", "ui.json": "{}" };
  const all = JSON.stringify({ ...files, "manifest.json": JSON.stringify(PAST.manifest) });
  const at = "2026-12-01T00:00:00.000Z";
  return Promise.resolve(`
    INSERT INTO versions (id, package, type, n, hash, author, base, note, files, createdAt, state)
      VALUES ('past@1', 'past', 'strategy', 1, 'x', 'claude', '', '以前的写法', '${all}', '${at}', 'retired');
    INSERT INTO records (kind, id, rev, state, at, data)
      VALUES ('strategy', 'past', 0, 'off', '${at}', '${JSON.stringify(PAST.record)}')`);
};
const d = drill((d) => d.trading(), past);

it("a version is read in the editor: its changes, its other files, and the list folded away", async () => {
  await d.agent.submit(eager({ name: "看涨期权" }), "换一个名字", "call-buyer@1");
  await d.owner.go("/orders");
  await d.owner.link(/换一个名字/);
  await d.owner.tab("代码");
  const code = d.owner.page.getByRole("region", { name: "代码" });
  // It opens at the file and the line that changed.
  await d.owner.sees("manifest.json");
  await d.owner.sees("已修改");
  await code.getByText('"name": "看涨期权"').waitFor();
  await d.shot(d.owner, "phone-version");
  await d.owner.press("展开目录");
  const files = d.owner.page.getByRole("navigation", { name: "文件" });
  await files.getByRole("button", { name: "strategy.ts" }).click();
  await code.getByText("export const reducer").waitFor();
  expect(await files.count()).toBe(0);
  await d.owner.press("展开目录");
  await d.owner.press("收起目录");
  expect(await files.count()).toBe(0);
  // On a desk it starts closed as well.
  await d.owner.page.setViewportSize(DESK.viewport!);
  expect(await files.count()).toBe(0);
  await d.owner.press("展开目录");
  await files.getByRole("button", { name: "page.html" }).click();
  await code.getByText('id="payoff"').waitFor();
  await d.owner.page.setViewportSize(PHONE.viewport!);
});

it("a change in the last lines is in sight as well when the page opens", async () => {
  const files = eager();
  await d.agent.submit(
    { ...files, "strategy.ts": `${files["strategy.ts"]!.trimEnd()}\n\n// the last line\n` },
    "只改最后一行",
    "call-buyer@1",
  );
  await d.owner.go("/orders");
  await d.owner.link(/只改最后一行/);
  await d.owner.tab("代码");
  const change = d.owner.page.locator("[data-change]").first();
  await change.waitFor();
  const bar = d.owner.slider("滑动批准");
  const bottom = async (l: typeof change) => (await l.boundingBox())!;
  await expect.poll(async () => (await bottom(change)).y + 20 < (await bottom(bar)).y).toBe(true);
});

it("a version rejected stays out, and needs no passkey", async () => {
  await d.owner.go("/versions/call-buyer@3");
  await d.owner.finger(false);
  await d.owner.menu("拒绝这一稿");
  await d.owner.page.getByRole("dialog").getByLabel("告诉 claude 原因").fill("最后一行是多余的");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "拒绝", exact: true }).click();
  await d.owner.sees("已拒绝");
  // Whoever looks at it later reads why.
  await d.owner.sees("你说：最后一行是多余的");
  await d.owner.finger(true);
  expect(await d.owner.slider("滑动批准").count()).toBe(0);
  await d.owner.go("/orders");
  await d.owner.page.getByRole("navigation", { name: "主导航" }).waitFor();
  expect(await d.owner.page.getByText("只改最后一行").count()).toBe(0);
});

it("code with a syntax error says where and cannot be approved", async () => {
  await d.agent.submit(
    { ...eager(), "strategy.ts": "export const reducer = {\n  1 (\n" },
    "有语法错误",
    "call-buyer@1",
  );
  await d.owner.go("/versions/call-buyer@4");
  await d.owner.sees("第 2 行有语法错误");
  expect(await d.owner.page.getByRole("slider").isDisabled()).toBe(true);
});

it("a version rolls back with a position open, and a bad one is banned for good", async () => {
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
  await d.agent.submit(eager({}, 2), "慢一点再看机会", "call-buyer@1");
  // The keys chosen before are chosen still.
  await d.owner.approve("call-buyer@5");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中", 60);
  await d.owner.menu("历史版本");
  // What the funds did under it is told in figures that tell, here and not where one decides on code.
  await d.owner.sees(/^资金(没有变|(多了|少了) [\d.]*[1-9][\d.]* BTC)$/);
  await d.shot(d.owner, "phone-history");
  await d.owner.link(/第 1 版/);
  await d.owner.putOn(/滑动回退到/);
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("运行中", 60);
  await d.owner.sees("持仓中");
  await d.owner.go("/versions/call-buyer@5");
  await d.owner.chosen("禁用这个版本", "禁用");
  await d.owner.sees("已禁用");
  expect(await d.owner.page.getByRole("slider").count()).toBe(0);
});

it("a newer draft never takes the place of the one looked at: the owner is asked, and approves what he sees", async () => {
  const draft = (words: string) => {
    const files = eager({}, 2);
    return { ...files, "strategy.ts": `${files["strategy.ts"]!.trimEnd()}\n// ${words}\n` };
  };
  const sixth = await d.agent.submit(draft("六"), "第六稿：多一行注释", "call-buyer@1");
  await d.owner.go(`/versions/${sixth}`);
  await d.owner.sees("第 3 版 第 1 稿");
  // Its author's line stands beside it.
  await d.owner.page.getByRole("heading", { name: "动态" }).waitFor();
  const seventh = await d.agent.submit(draft("七"), "第七稿：换一行注释", sixth);
  const asked = d.owner.page.getByRole("dialog");
  await asked.getByText("有新的一稿，要刷新吗？").waitFor();
  await asked.getByText("第七稿：换一行注释").waitFor();
  await d.shot(d.owner, "phone-newer-draft");
  await asked.getByRole("button", { name: "不刷新", exact: true }).click();
  // He stays where he was, and a button leads to the newer one.
  await d.owner.sees("有更新：第 3 版 第 2 稿");
  await d.owner.page.getByRole("button", { name: "去看", exact: true }).waitFor();
  await d.owner.sees("第 3 版 第 1 稿");
  await d.shot(d.owner, "phone-newer-put-off");
  // What he slides for is what he looks at; the one after it waits on.
  await d.owner.putOn();
  await d.owner.go(`/versions/${sixth}`);
  await d.owner.sees("第 3 版");
  // The strategy's own page calls what runs by that number, not by the draft's.
  await d.owner.go("/strategies/call-buyer");
  await d.owner.page.getByRole("link", { name: "第 3 版", exact: true }).waitFor();
  await d.owner.go("/orders");
  await d.owner.link(/第七稿：换一行注释/);
  // The one before it is the third version now, so this would be the fourth, and its first draft.
  await d.owner.sees("第 4 版 第 1 稿");
  await d.owner.slider("滑动批准").waitFor();
  expect(seventh).toBe("call-buyer@7");
});

it("a strategy written the old way says so, and its version can still be read", async () => {
  await d.owner.go("/strategies/past");
  await d.owner.sees("以前的策略");
  await d.owner.sees("它的写法已经不支持了，请换上新写法的版本");
  await d.shot(d.owner, "phone-past");
  await d.owner.go("/versions/past@1");
  await d.owner.sees("以前的写法");
  await d.owner.page.getByRole("region", { name: "代码" }).waitFor();
});
