import { expect, it } from "vite-plus/test";
import { pages } from "../src/drill.ts";
import { DESK } from "../src/people.ts";
import { CONSOLE } from "../src/stack.ts";

const d = pages("trading");

it("an agent's name is used once", async () => {
  await d.owner.go("/people");
  const add = d.owner.page.getByRole("dialog").getByRole("button", { name: "添加" });
  await d.owner.menu("添加 Agent", "添加");
  await add.click();
  await d.owner.sees("先写名字");
  // The message that says so has the word in its name too.
  await d.owner.page.getByLabel("名字", { exact: true }).fill("claude");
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
  await viewer.own().locator("#sum:visible, #none:visible").waitFor();
  await d.shot(viewer, "desk-viewer");
  // The page has its button all the same; what it asks for in a viewer's hands is dropped.
  await viewer
    .own()
    .getByRole("button", { name: "全部平仓" })
    .click({ timeout: 5000 })
    .catch(() => {});
  expect(await viewer.page.getByRole("dialog").count()).toBe(0);
  await viewer.press("更多");
  const lines = viewer.page.getByRole("dialog").getByRole("button");
  await lines.first().waitFor();
  expect(await lines.allTextContents()).toEqual(["参数", "运行记录", "历史版本"]);
  // What is set can be read there and not changed.
  await lines.filter({ hasText: "参数" }).click();
  await viewer.page.getByRole("dialog").getByText("一次最多花").waitFor();
  expect(await viewer.page.getByRole("dialog").getByRole("combobox").count()).toBe(0);
  await viewer.page.keyboard.press("Escape");
  await viewer.page.getByRole("dialog").waitFor({ state: "hidden" });
  await viewer.go("/");
  await viewer.sees("运行中策略");
  expect(await viewer.page.getByRole("button", { name: "更多" }).count()).toBe(0);
  const refused = await viewer.page.evaluate(
    async () => (await fetch("/api/requests", { method: "POST", body: "{}" })).status,
  );
  expect(refused).toBe(403);
  for (const closed of ["/keys", "/people"]) {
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
  await viewer.own().locator("#sum:visible, #none:visible").waitFor();
  await d.owner.go("/people");
  await d.owner.confirm("移除 林晓", "移除");
  await d.owner.sees("已移除");
  // From that moment he changes nothing: a write asks the database who he is.
  const out = await viewer.page.evaluate(
    async () => (await fetch("/api/requests", { method: "POST", body: "{}" })).status,
  );
  expect(out).toBe(401);
  // His browser remembers who he was for a few minutes, the owner's choice, and reads on for as
  // long. Once it no longer does, the page he had open goes too, by itself.
  await viewer.page.context().clearCookies({ name: /session_data/ });
  await viewer.page.waitForURL("**/login**");
  await viewer.page.context().close();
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
