import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";
import { DESK } from "../src/people.ts";
import { CONSOLE, SIGN } from "../src/stack.ts";

const d = drill((d) => d.trading());

it("a wrong setup code or a wrong finger makes no owner, and nobody sets it up twice", async () => {
  const other = await d.open();
  await other.go("/setup");
  await other.page.getByLabel("设置码").fill("wrong");
  await other.press("创建管理员的通行密钥");
  await other.sees("已经设置过了");
  await other.go("/keys");
  await other.page.waitForURL("**/login**");
});

it("an agent's name is used once", async () => {
  await d.owner.go("/people");
  await d.owner.press("添加");
  await d.owner.press("下一步");
  await d.owner.sees("先写名字");
  await d.owner.page.getByLabel("名字").fill("claude");
  await d.owner.press("下一步");
  await d.owner.press("确定");
  await d.owner.sees("这个名字已经用了");
});

it("a viewer sees the same and can do nothing", async () => {
  await d.owner.go("/people");
  await d.owner.press("邀请");
  await d.owner.page.getByLabel("名字").fill("林晓");
  await d.owner.press("下一步");
  await d.owner.press("确定");
  await d.owner.sees("林晓 已添加");
  const link = (await d.owner.page.getByRole("dialog").locator("code").textContent())!;
  await d.shot(d.owner, "phone-invite");
  await d.owner.press("我已经存好了");
  const viewer = await d.open(DESK);
  await viewer.page.goto(link);
  await viewer.press("创建通行密钥");
  await viewer.sees("运行中");
  await viewer.go("/strategies/call-buyer");
  await viewer.sees("盈亏（美元）");
  await d.shot(viewer, "desk-viewer");
  for (const name of ["立即平仓", "暂停开仓", "管理", "紧急停止"])
    expect(await viewer.page.getByRole("button", { name }).count()).toBe(0);
  expect(await viewer.page.getByRole("tab", { name: "日志" }).count()).toBe(0);
  const refused = await viewer.page.evaluate(
    async () => (await fetch("/api/requests", { method: "POST", body: "{}" })).status,
  );
  expect(refused).toBe(403);
  for (const closed of ["/keys", "/people"]) {
    await viewer.go(closed);
    await viewer.page.waitForURL(`${CONSOLE}/`);
  }
  await viewer.go("/versions/call-buyer@1");
  await viewer.sees("管理员");
  await viewer.page.goto(`${SIGN}/#1001`);
  await viewer.sees("只有管理员能用");
  await viewer.go("/strategies/call-buyer");
  await viewer.sees("盈亏（美元）");
  await d.owner.go("/people");
  await d.owner.confirm("移除 林晓", "移除");
  await d.owner.sees("已移除");
  // The page he had open goes too, by itself.
  await viewer.page.waitForURL("**/login**");
  await viewer.page.context().close();
});

it("an agent removed is out at once", async () => {
  await d.owner.go("/people");
  await d.owner.confirm("移除 claude", "移除");
  await d.owner.sees("已移除");
  expect(await d.agent.call("list_strategies")).toContain("401");
});

it("signed out and in again, one lands where one was going", async () => {
  await d.owner.go("/notices");
  await d.owner.press("切换侧栏");
  await d.owner.press("退出登录");
  await d.owner.page.waitForURL("**/login**");
  await d.shot(d.owner, "phone-login");
  await d.owner.go("/people");
  await d.owner.page.waitForURL("**/login**");
  await d.owner.press("用通行密钥登录");
  await d.owner.page.waitForURL(`${CONSOLE}/people`);
});
