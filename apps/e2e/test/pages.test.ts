// A strategy's own page: what it draws, what it may ask for, and what it may not reach.
import { expect, it } from "vite-plus/test";
import { drill, eager } from "../src/drill.ts";

const d = drill(async (d) => {
  await d.holding();
});
const PAGE = "page.html";
const colourOf = () =>
  d.owner
    .own()
    .locator("body")
    .evaluate((e) => getComputedStyle(e).color);

it("a chart of its own follows the finger, in the colours of the look chosen", async () => {
  await d.owner.go("/strategies/call-buyer");
  const own = d.owner.own();
  // The chart says in its name what comes of the price pointed at: to hold it to the end, and to
  // sell it today.
  const chart = own.getByRole("img", { name: /盈亏图/ });
  const said = () => chart.getAttribute("aria-label");
  await expect.poll(said).toMatch(/持有到期[亏赚] [\d.]+ BTC，现在卖出大约[亏赚] [\d.]+ BTC/);
  await own.getByText("最多亏 0.001 BTC").waitFor();
  await own.getByText("平值波动率 53%，低于你设的 55%").waitFor();
  await d.shot(d.owner, "phone-own-page");
  const [was, line] = [await said(), own.locator(".here")];
  const at = await line.getAttribute("x1");
  // Pointed at, it says what comes of the price there: nothing beside it is to be moved.
  const box = (await chart.boundingBox())!;
  await chart.hover({ position: { x: box.width - 12, y: box.height / 2 } });
  expect(await own.getByRole("slider").count()).toBe(0);
  expect(await said()).not.toBe(was);
  expect(await line.getAttribute("x1")).not.toBe(at);
  // The page is as high as what it holds: nothing in it scrolls by itself.
  const room = await own
    .locator("html")
    .evaluate((e) => [e.scrollHeight - e.clientHeight, e.scrollWidth - e.clientWidth]);
  expect(room).toEqual([0, 0]);

  const dark = await colourOf();
  await d.owner.page.evaluate(() => {
    document.documentElement.dataset.look = "light";
    document.documentElement.classList.remove("dark");
  });
  await expect.poll(colourOf).not.toBe(dark);
  expect(await colourOf()).toBe(
    await d.owner.page.evaluate(() => getComputedStyle(document.body).color),
  );
  await d.shot(d.owner, "phone-own-page-light");
});

it("what it is not allowed to ask for is dropped", async () => {
  await d.owner.go("/strategies/call-buyer");
  const own = d.owner.own();
  await own.getByRole("button", { name: "平一半" }).waitFor();
  const frame = d.owner.page.frames().find((f) => f.url().includes("page.strategies.test"))!;
  await frame.evaluate(() => {
    const say = (it: unknown) => parent.postMessage(it, "*");
    for (const [name, input] of [
      ["look", {}],
      ["takeOff", {}],
      ["close", { share: 7 }],
      ["close", { other: 10 }],
      ["set", { funds: 1 }],
      ["set", {}],
      ["toString", {}],
    ])
      say({ says: "dispatch", name, input });
    say("nonsense");
    say({ says: "dispatch", name: 1 });
  });
  await d.owner.page.waitForTimeout(500);
  expect(await d.owner.page.getByRole("dialog").count()).toBe(0);
  await frame.evaluate(() =>
    parent.postMessage({ says: "dispatch", name: "set", input: { takeProfit: 30 } }, "*"),
  );
  await d.owner.page.getByRole("dialog").getByText("现在 50%").waitFor();
  await d.shot(d.owner, "phone-asks-to-set");
  await d.owner.press("取消");
});

it("a version that changes only what is shown says so, and is shown without a restart", async () => {
  const files = eager();
  const page = files[PAGE]!.replace("<b>买入看涨期权</b>", "<b>现在拿着的</b>");
  await d.agent.submit({ ...files, [PAGE]: page }, "换一个标题", "call-buyer@1");
  // What it may do is listed whole where it was first asked for; a later one says what it has more.
  await d.owner.go("/versions/call-buyer@1");
  await d.owner.sees("能请你签订单");
  await d.owner.sees("不只是读");
  await d.owner.sees("策略说：买入和卖出看涨期权");
  await d.owner.go("/versions/call-buyer@2");
  await d.owner.sees("只改了展示，交易代码和权限都没有变");
  // It is looked at first as it would stand there, drawn from what the strategy has now.
  await d.owner.own().getByText("现在拿着的").waitFor();
  await d.shot(d.owner, "phone-version-display");
  await d.owner.tab("代码");
  await d.owner.page.getByRole("region", { name: "代码" }).getByText("现在拿着的").waitFor();
  await d.shot(d.owner, "phone-version-code");
  await d.owner.putOn();
  await d.owner.go("/strategies/call-buyer");
  await d.owner.own().getByText("现在拿着的").waitFor();
  await d.owner.sees("持仓中");
});
