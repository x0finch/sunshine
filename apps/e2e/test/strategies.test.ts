import { expect, it } from "vite-plus/test";
import { drill, fast } from "../src/drill.ts";
import { example } from "../src/people.ts";

const d = drill(async (d) => {
  await d.trading();
  const files = example("vol-watch", fast(2));
  const page = JSON.parse(files["ui.json"]!);
  page.elements.actions.children = ["buttons"];
  page.elements.buttons = { type: "Row", props: { justify: "end" }, children: ["check"] };
  await d.agent.submit({ ...files, "ui.json": JSON.stringify(page) }, "监控 BTC 期权波动率");
  await d.owner.approve("vol-watch@1");
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
});

it("the strategy's page shows its figures and its commands work", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.sees("BTC 平值波动率");
  await d.owner.page.getByRole("img", { name: "BTC 隐含波动率" }).waitFor();
  await d.shot(d.owner, "phone-watch");
  // A row of buttons stands where the strategy says, and at the left when it says nothing.
  const box = async (name: string) =>
    (await d.owner.page.getByRole("button", { name }).boundingBox())!;
  const check = await box("马上检查");
  expect(Math.round(d.owner.page.viewportSize()!.width - check.x - check.width)).toBe(20);
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  expect(Math.round((await box("立即平仓")).x)).toBe(20);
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

it("what a strategy did is read before what is set, and a first day draws no history", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.page.getByRole("link", { name: /#\d{4,}/ }).waitFor();
  const titles = await d.owner.page.getByRole("heading", { level: 2 }).allTextContents();
  expect(titles).toEqual(["持仓", "平值波动率", "行情", "订单", "参数"]);
  const funds = d.owner.page.getByRole("region", { name: "资金" });
  await funds.getByText("BTC").waitFor();
  expect(await funds.getByRole("img").count()).toBe(0);
  // Said only once it is late.
  expect(await d.owner.page.getByText(/更新$/).count()).toBe(0);
});

it("what the reader opened on a strategy's page stays open while its figures move", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.sees("$100,000");
  await d.owner.press(/^超过多少提醒：/);
  const choice = d.owner.page.getByRole("menuitemradio", { name: "75%" });
  await choice.waitFor();
  await d.s.okx({ spot: 101_000 });
  await d.owner.sees("$101,000", 30);
  expect(await choice.isVisible()).toBe(true);
  await d.owner.page.keyboard.press("Escape");
  await d.s.okx({ spot: 100_000 });
  await d.owner.sees("$100,000", 30);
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
  const shown = d.owner.page.getByRole("button", { name: /^一次最多花：/ });
  const close = d.owner.page.getByRole("button", { name: "立即平仓" });
  await close.evaluate((e) => e.setAttribute("data-same", ""));

  await d.owner.pick("一次最多花", "0.002 BTC");
  await sheet.getByText("0.001 BTC → 0.002 BTC").waitFor();
  await d.shot(d.owner, "phone-settings");
  await d.owner.finger(false);
  await d.owner.press("签名确认");
  await d.owner.sees("什么都没改");
  await d.owner.press("取消");
  await d.owner.finger(true);
  expect(await shown.textContent()).toBe("0.001 BTC");
  expect(await params()).toEqual(before);

  await d.owner.pick("一次最多花", "0.002 BTC");
  await d.owner.press("签名确认");
  await d.owner.sees("参数已修改");
  await expect.poll(() => shown.textContent()).toBe("0.002 BTC");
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
  await d.owner.sees(/^BTC [\d,]+ 看[涨跌] \d+ 月 \d+ 日$/);
  await d.shot(d.owner, "phone-agent-strategy");
});

it("taken off and put back", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.chosen("下线", "确定");
  await d.owner.sees("已下线", 30);
  await d.owner.chosen("重新上线", "确定");
  await d.owner.sees("运行中", 30);
});

it("a strategy that falls is shown as fallen, and said once", async () => {
  const files = example("vol-watch", fast(1));
  files["strategy.ts"] = files["strategy.ts"]!.replace(
    "tick(ctx: Context): void {",
    "tick(ctx: Context): void {\n    process.exit(3);",
  );
  await d.agent.submit(files, "会挂的版本", "vol-watch@1");
  await d.owner.approve("vol-watch@2");
  await d.owner.go("/");
  await d.owner.sees("重启中", 40);
  await d.shot(d.owner, "phone-fallen");
  const fallen = async () =>
    (await d.s.okx()).telegram.filter((t) => t.startsWith("⚠️ <b>期权波动率监控 挂了")).length;
  // Telegram is told one thing at each call of the engine, so this comes about a second later.
  await expect.poll(fallen, { timeout: 10_000 }).toBe(1);
  expect((await d.s.okx()).telegram).toContain("✅ <b>引擎连上了</b>");
  await d.owner.page.waitForTimeout(8000);
  expect(await fallen()).toBe(1);
});

it("a page whose engine is gone says how old its figures are", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  expect(await d.owner.page.getByText(/更新$/).count()).toBe(0);
  await d.s.kill("engine");
  await d.owner.sees("1 分钟前更新", 90);
});
