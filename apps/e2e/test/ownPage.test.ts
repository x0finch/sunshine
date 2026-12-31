// A strategy's own page, where it takes the engine: what its button asks for goes through the
// platform's dialog, a version that changes only what is shown comes without a restart, and a page
// that hangs is taken down while the console goes on.
import { expect, it } from "vite-plus/test";
import { drill, eager } from "../src/drill.ts";

const d = drill((d) => d.holding());
const PAGE = "page.html";

it("its button only asks: the platform shows every value, and the owner may change it before signing", async () => {
  await d.owner.go("/strategies/call-buyer");
  const dialog = d.owner.page.getByRole("dialog");
  await d.owner.own().getByRole("button", { name: "平一半" }).click();
  await dialog.getByText("BTC 看涨期权：平仓？").waitFor();
  expect(await d.owner.picked("平掉多少").textContent()).toBe("50%");
  await d.shot(d.owner, "phone-asks");
  await d.owner.press("取消");
  await dialog.waitFor({ state: "hidden" });
  // It cannot ask on and on: for three seconds after a question was closed it is not listened to.
  await d.owner.page.clock.install();
  await d.owner.own().getByRole("button", { name: "平一半" }).click();
  // That nothing comes can only be waited for.
  await d.owner.page.waitForTimeout(500);
  expect(await dialog.count()).toBe(0);
  await d.owner.page.clock.fastForward("00:03");
  await d.owner.page.clock.resume();
  await d.owner.own().getByRole("button", { name: "平一半" }).click();
  await d.owner.pick("平掉多少", "100%");
  await dialog.getByRole("button", { name: "确定" }).click();
  await d.owner.sees(/已提出 #\d+，还要你签名/);
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await d.owner.sees("2 → 0");
  await d.owner.chosen("拒绝这张单", "拒绝");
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
  expect(await d.owner.page.getByText("能请你签订单").count()).toBe(0);
  expect(await d.owner.page.getByText(/^多了：/).count()).toBe(0);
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

it("a page that hangs is taken down, and opened again only by hand", async () => {
  const files = eager();
  const stuck = `${files[PAGE]}<script>setTimeout(() => { for (;;); }, 1500);</script>`;
  await d.agent.submit({ ...files, [PAGE]: stuck }, "会卡住的页面", "call-buyer@2");
  await d.owner.approve("call-buyer@3");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("这个页面打不开", 30);
  expect(await d.owner.page.locator("iframe").count()).toBe(0);
  // Everything else is there, its button too.
  await d.owner.press("更多");
  await d.owner.page
    .getByRole("dialog")
    .getByRole("button", { name: "平仓", exact: true })
    .waitFor();
  await d.owner.away();
  await d.owner.page.reload();
  await d.owner.sees("这个页面上次卡住了");
  expect(await d.owner.page.locator("iframe").count()).toBe(0);
  await d.shot(d.owner, "phone-hung");
  await d.owner.press("打开");
  await d.owner.own().locator("#sum:visible, #none:visible").waitFor();
});
