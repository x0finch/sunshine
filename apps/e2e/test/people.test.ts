import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";
import { DESK } from "../src/people.ts";
import { CONSOLE } from "../src/stack.ts";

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

it("the owner is led to give the engine his public key, and sees when it knows him", async () => {
  await d.owner.go("/connect");
  await d.owner.status("引擎已经认出你");
  await d.shot(d.owner, "phone-connected");
  await d.owner.link("开始使用");
  await d.owner.page.waitForURL("**/orders");
  await d.s.kill("engine");
  d.s.startEngine({ OWNER_KEYS: "[]" });
  await d.owner.go("/orders");
  await d.owner.press("引擎还不认识你");
  await d.owner.page.waitForURL("**/connect");
  await d.owner.status("引擎已连接，还不认识你");
  expect(await d.owner.page.getByRole("link", { name: "开始使用" }).count()).toBe(0);
  const at = (name: string) =>
    d.owner.page.getByRole("link", { name, exact: true }).getAttribute("href");
  expect(await at("打开 GitHub 环境")).toMatch(/owner\/repo\/settings\/environments$/);
  expect(await at("打开发布")).toMatch(/owner\/repo\/actions\/workflows\/release\.yml$/);
  await d.shot(d.owner, "phone-connect");
  await d.s.kill("engine");
  d.s.startEngine();
  await d.owner.status("引擎已经认出你");
});

it("an agent's name is used once", async () => {
  await d.owner.go("/people");
  const add = d.owner.page.getByRole("dialog").getByRole("button", { name: "添加" });
  await d.owner.menu("添加 Agent", "添加");
  await add.click();
  await d.owner.sees("先写名字");
  await d.owner.page.getByLabel("名字").fill("claude");
  await add.click();
  await d.owner.sees("这个名字已经用了");
});

it("a viewer sees the same and can do nothing", async () => {
  await d.owner.go("/people");
  await d.owner.menu("邀请只读用户", "添加");
  await d.owner.page.getByLabel("名字").fill("林晓");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "添加" }).click();
  await d.owner.sees("林晓 已添加");
  const link = (await d.owner.page.getByRole("dialog").locator("code").textContent())!;
  await d.shot(d.owner, "phone-invite");
  await d.owner.press("我已经存好了");
  const viewer = await d.open(DESK);
  await viewer.page.goto(link);
  await viewer.press("创建通行密钥");
  await viewer.page.waitForURL("**/orders");
  await viewer.page
    .getByRole("link", { name: /^订单.*待签名/ })
    .first()
    .waitFor();
  await viewer.go("/strategies/call-buyer");
  await viewer.sees("平值波动率");
  await d.shot(viewer, "desk-viewer");
  expect(await viewer.page.getByRole("button", { name: "立即平仓" }).count()).toBe(0);
  await viewer.press("更多");
  await viewer.page.getByRole("menuitem").first().waitFor();
  expect(await viewer.page.getByRole("menuitem").allTextContents()).toEqual(["历史版本"]);
  await viewer.go("/");
  await viewer.sees("运行中策略");
  expect(await viewer.page.getByRole("button", { name: "更多" }).count()).toBe(0);
  const refused = await viewer.page.evaluate(
    async () => (await fetch("/api/requests", { method: "POST", body: "{}" })).status,
  );
  expect(refused).toBe(403);
  for (const closed of ["/keys", "/people", "/connect"]) {
    await viewer.go(closed);
    await viewer.page.waitForURL(`${CONSOLE}/`);
  }
  await viewer.go("/versions/call-buyer@1");
  await viewer.sees("使用中");
  expect(await viewer.page.getByRole("button", { name: "更多" }).count()).toBe(0);
  await viewer.go(`/orders/1001?sign=true`);
  await viewer.sees("动态");
  expect(await viewer.page.getByRole("dialog").count()).toBe(0);
  await viewer.go("/strategies/call-buyer");
  await viewer.sees("平值波动率");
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
  await d.owner.go("/settings");
  await d.owner.menu("退出登录");
  await d.owner.page.waitForURL("**/login**");
  await d.shot(d.owner, "phone-login");
  await d.owner.go("/people");
  await d.owner.page.waitForURL("**/login**");
  await d.owner.press("用通行密钥登录");
  await d.owner.page.waitForURL(`${CONSOLE}/people`);
});
