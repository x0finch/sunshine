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

it("the strategy's page shows its figures and its commands work", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.sees("BTC 平值波动率");
  await d.owner.page.getByRole("img", { name: "BTC 隐含波动率" }).waitFor();
  await d.owner.done("75%", "确定");
  expect(await d.owner.page.getByRole("button", { name: "75%" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  await d.shot(d.owner, "phone-watch");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.page.getByRole("slider").focus();
  await d.owner.page.keyboard.press("ArrowRight");
  await d.owner.done("改", "确定");
  await d.owner.sees("56%");
  await d.owner.done("暂停开仓", "确定");
  await d.owner.sees("已暂停开仓");
  await d.shot(d.owner, "phone-strategy");
});

it("with the wrong finger nothing changes", async () => {
  await d.owner.finger(false);
  await d.owner.confirm("恢复开仓", "确定");
  await d.owner.sees("什么都没改");
  await d.owner.press("取消");
  await d.owner.sees("已暂停开仓");
  await d.owner.finger(true);
  await d.owner.done("恢复开仓", "确定");
});

it("the log says what the strategy did, and the tab stays through a reload", async () => {
  await d.s.okx({ vol: 0.95 });
  await d.owner.go("/strategies/vol-watch");
  await d.owner.sees("偏高");
  await d.s.okx({ vol: 0.5 });
  await d.owner.tab("日志");
  await d.owner.sees("波动率回落到");
  await d.owner.page.reload();
  await d.owner.sees("波动率回落到");
  expect(await d.owner.page.getByRole("tab", { name: "日志" }).getAttribute("aria-selected")).toBe(
    "true",
  );
  await d.shot(d.owner, "phone-logs");
});

it("an agent drives a strategy of its own, and the owner signs what comes of it", async () => {
  await d.agent.submit(example("idea-desk", fast(2)), "由 Agent 驱动，按你设的预算和次数提单");
  await d.owner.approve("idea-desk@1", "手机下单");
  await d.owner.go("/strategies/idea-desk");
  await d.owner.sees("运行中", 30);
  const orders = JSON.parse(await d.agent.call("read_orders")) as {
    shown: { request: { body: string } };
  }[];
  const { instId } = JSON.parse(orders[0]!.shown.request.body) as { instId: string };
  const say = (message: object) =>
    d.agent.call("tell_strategy", { strategy: "idea-desk", message });
  expect(await say({ do: "nothing", why: "价格在区间中部，没有优势" })).toContain('"heard":true');
  await d.owner.sees("价格在区间中部，没有优势");
  await say({ do: "buy", why: "跨周波动率偏低", instrument: instId, size: "1" });
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await d.owner.sees("claude：跨周波动率偏低");
  await d.owner.sign(id);
  await d.owner.status("已成交");
  await d.owner.go("/strategies/idea-desk");
  await d.owner.sees(instId);
  await d.shot(d.owner, "phone-agent-strategy");
});

it("taken off and put back", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.press("管理");
  await d.owner.page.getByRole("menuitem", { name: "下线" }).click();
  await d.owner.press("确定");
  await d.owner.sees("已下线", 30);
  await d.owner.press("管理");
  await d.owner.page.getByRole("menuitem", { name: "重新上线" }).click();
  await d.owner.press("确定");
  await d.owner.sees("运行中", 30);
});

it("a strategy that falls is shown as fallen, and said once", async () => {
  const files = example("vol-watch", fast(1));
  files["strategy.py"] = files["strategy.py"]!.replace(
    "def tick(self, ctx):",
    "def tick(self, ctx):\n        import os; os._exit(3)",
  );
  await d.agent.submit(files, "会挂的版本", "vol-watch@1");
  await d.owner.approve("vol-watch@2");
  await d.owner.go("/");
  await d.owner.sees("挂了，正在重启", 40);
  await d.shot(d.owner, "phone-fallen");
  const fallen = async () =>
    (await d.s.okx()).telegram.filter((t) => t.startsWith("期权波动率监控 挂了，正在重启")).length;
  await expect.poll(fallen).toBe(1);
  await d.owner.page.waitForTimeout(8000);
  expect(await fallen()).toBe(1);
});
