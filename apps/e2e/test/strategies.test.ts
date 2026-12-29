import { expect, it } from "vite-plus/test";
import { drill, fast } from "../src/drill.ts";
import { example } from "../src/people.ts";

const d = drill(async (d) => {
  await d.trading();
  await d.agent.submit(example("vol-watch", fast(2)), "监控 BTC 期权波动率");
  await d.owner.approve("vol-watch@1");
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
});

it("the strategy's page shows its figures, and what it may do stands in the menu", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.own().getByText("BTC 平值波动率").waitFor();
  await d.owner.own().getByRole("cell").first().waitFor();
  await d.shot(d.owner, "phone-watch");
  await d.owner.chosen("马上检查", "确定");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.chosen("暂停开仓", "确定");
  await d.owner.sees("暂停中");
  await d.shot(d.owner, "phone-strategy");
  // It is listed with the paused ones, and says so among all.
  await d.owner.go("/");
  await d.owner.sees("运行中策略");
  const row = d.owner.page.getByRole("link", { name: /BTC 看涨期权/ });
  expect(await row.count()).toBe(0);
  await d.owner.menu("暂停中", "过滤策略");
  await d.owner.sees("暂停中策略");
  await row.waitFor();
  await d.owner.menu("全部", "过滤策略");
  await row.getByText("暂停中").waitFor();
});

it("what a strategy did is read before what is set, and a first hour draws no history", async () => {
  await d.owner.past({ "call-buyer": [1] });
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.page.getByRole("link", { name: /#\d{4,}/ }).waitFor();
  const titles = await d.owner.page.getByRole("heading", { level: 2 }).allTextContents();
  expect(titles).toEqual(["订单"]);
  const top = async (l: ReturnType<typeof d.owner.page.locator>) => (await l.boundingBox())!.y;
  const own = d.owner.page.getByRole("region", { name: "策略自己的页面" });
  expect(await top(own)).toBeLessThan(
    await top(d.owner.page.getByRole("heading", { name: "订单" })),
  );
  const funds = d.owner.page.getByRole("region", { name: "资金" });
  await funds.getByText("BTC").waitFor();
  expect(await funds.getByRole("img").count()).toBe(0);
  // Said only once it is late.
  expect(await d.owner.page.getByText(/更新$/).count()).toBe(0);
});

it("in its first week the funds are drawn by the hour, and the hour pointed at is told", async () => {
  await d.owner.past({ "call-buyer": [0.031, 0.0312, 0.0377, 0.0405, 0.0366, 0.0368] });
  await d.owner.go("/strategies/call-buyer");
  const funds = d.owner.page.getByRole("region", { name: "资金" });
  const chart = funds.getByRole("img", { name: "资金历史，按小时" });
  await chart.waitFor();
  await d.shot(d.owner, "phone-funds-hours");
  // The whole of it is one week at most, so there are no days to choose from.
  expect(await funds.getByRole("radiogroup", { name: "时间范围" }).count()).toBe(0);
  const box = (await chart.boundingBox())!;
  await d.owner.page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
  await funds.getByText("0.04050 BTC").waitFor();
  await funds.getByText(/月 \d+ 日 \d+ 点/).waitFor();
  await d.owner.page.mouse.move(0, 0);
  await d.owner.page.unrouteAll({ behavior: "wait" });
});

it("what the reader opened on a strategy's page stays open while its figures move", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.own().getByText("$100,000").waitFor();
  await d.owner.menu("参数");
  await d.owner.picked("超过多少提醒").click();
  const choice = d.owner.page.getByRole("option", { name: "75%" });
  await choice.waitFor();
  await d.s.okx({ spot: 101_000 });
  await d.owner.own().getByText("$101,000").waitFor({ timeout: 30_000 });
  expect(await choice.isVisible()).toBe(true);
  await d.owner.page.keyboard.press("Escape");
  await choice.waitFor({ state: "hidden" });
  await d.owner.page.keyboard.press("Escape");
  await d.owner.page.getByRole("dialog").waitFor({ state: "hidden" });
  await d.s.okx({ spot: 100_000 });
  await d.owner.own().getByText("$100,000").waitFor({ timeout: 30_000 });
});

it("a setting changes with one signature on what it was and what it will be, or not at all", async () => {
  const params = async () =>
    (
      (await d.owner.page.evaluate(async () =>
        (await fetch("/api/strategies/call-buyer?days=30")).json(),
      )) as { strategy: { params: Record<string, unknown> } }
    ).strategy.params;
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  const before = await params();
  const sheet = d.owner.page.getByRole("dialog");
  const shown = d.owner.picked("一次最多花");
  const close = d.owner.own().getByRole("button", { name: "全部平仓" });
  await close.evaluate((e) => e.setAttribute("data-same", ""));

  // What is set stands in the page's menu, not on the page.
  await d.owner.menu("参数");
  await d.owner.pick("一次最多花", "0.002 BTC");
  await sheet.getByText("0.001 BTC → 0.002 BTC").waitFor();
  await d.shot(d.owner, "phone-settings");
  await d.owner.finger(false);
  await d.owner.press("签名确认");
  await d.owner.sees("什么都没改");
  await d.owner.press("取消");
  await d.owner.finger(true);
  await sheet.waitFor({ state: "hidden" });
  await d.owner.menu("参数");
  expect(await shown.textContent()).toBe("0.001 BTC");
  expect(await params()).toEqual(before);

  await d.owner.pick("一次最多花", "0.002 BTC");
  await d.owner.press("签名确认");
  await d.owner.sees("参数已修改");
  await sheet.waitFor({ state: "hidden" });
  await d.owner.menu("参数");
  await expect.poll(() => shown.textContent()).toBe("0.002 BTC");
  await d.owner.page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  expect(await params()).toEqual({ ...before, budget: 0.002 });
  // New figures go into the page that is there; it is not built again under a finger.
  expect(await close.getAttribute("data-same")).toBe("");
  await d.owner.menu("历史版本");
  await d.owner.sees("一次最多花 改成 0.002 BTC");
});

it("with the wrong finger nothing changes", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.finger(false);
  await d.owner.menu("恢复开仓");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "确定" }).click();
  await d.owner.sees("什么都没改");
  await d.owner.press("取消");
  // The question is gone before the next is asked.
  await d.owner.page.getByRole("dialog").waitFor({ state: "hidden" });
  await d.owner.sees("暂停中");
  await d.owner.finger(true);
  await d.owner.chosen("恢复开仓", "确定");
});

it("the log says what the strategy did, and stays through a reload", async () => {
  await d.s.okx({ vol: 0.95 });
  await d.owner.go("/strategies/vol-watch");
  await d.owner.sees("偏高");
  await d.s.okx({ vol: 0.5 });
  await d.owner.menu("日志");
  await d.owner.sees("波动率回落到");
  await d.owner.page.reload();
  await d.owner.sees("波动率回落到");
  await d.shot(d.owner, "phone-logs");
});

it("a page whose engine is gone says how old its figures are", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  expect(await d.owner.page.getByText(/更新$/).count()).toBe(0);
  await d.s.kill("engine");
  // The minute passes on the phone alone.
  await d.owner.page.clock.install();
  await d.owner.page.reload();
  await d.owner.sees("持仓中");
  expect(await d.owner.page.getByText(/更新$/).count()).toBe(0);
  await d.owner.page.clock.fastForward("01:05");
  await d.owner.sees("1 分钟前更新");
});
