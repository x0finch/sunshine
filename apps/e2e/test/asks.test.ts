// What a strategy's own page asks for goes through the platform's dialog and the owner's passkey.
import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";

const d = drill((d) => d.holding());

it("its button only asks: the platform shows every value, and the owner may change it before signing", async () => {
  await d.owner.go("/strategies/call-buyer");
  const dialog = d.owner.page.getByRole("dialog");
  await d.owner.own().getByRole("button", { name: "平一半" }).click();
  await dialog.getByText("BTC 看涨期权：平仓？").waitFor();
  expect(await d.owner.picked("平掉多少").textContent()).toBe("50%");
  await d.shot(d.owner, "phone-asks");
  await d.owner.press("取消");
  await dialog.waitFor({ state: "hidden" });
  // It cannot ask on and on.
  await d.owner.own().getByRole("button", { name: "平一半" }).click();
  await d.owner.page.waitForTimeout(500);
  expect(await dialog.count()).toBe(0);
  await d.owner.page.waitForTimeout(3000);
  await d.owner.own().getByRole("button", { name: "平一半" }).click();
  await d.owner.pick("平掉多少", "100%");
  await dialog.getByRole("button", { name: "确定" }).click();
  await d.owner.sees(/已提出 #\d+，还要你签名/);
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await d.owner.sees("2 → 0");
  await d.owner.chosen("拒绝这张单", "拒绝");
});

it("no frame is left on the page when a trade key is opened", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.chosen("平仓", "确定");
  await d.owner.toSign(await d.next());
  // No page of the console has both today; the key does not count on that.
  await d.owner.page.evaluate(() => document.body.append(document.createElement("iframe")));
  await d.owner.slide();
  await d.owner.status("已成交");
  expect(await d.owner.page.locator("iframe").count()).toBe(0);
});

it("a page that was still on its way does not come while a key is typed", async () => {
  const { page } = d.owner;
  let come!: () => void;
  const held = new Promise<void>((done) => (come = done));
  await page.route("**/api/versions/*/page", async (route) => {
    await held;
    await route.continue();
  });
  const library = await page.evaluate(async () => (await fetch("/api/keys")).json());
  await page.route("**/api/keys", (route) => route.fulfill({ json: { ...library, keys: [] } }));
  await d.owner.go("/strategies/call-buyer");
  await page.reload();
  await d.owner.menu("更换密钥");
  await d.owner.page.getByRole("button", { name: "添加密钥" }).first().click();
  await d.owner.page.getByLabel("API Key").fill("half-typed");
  come();
  await page.getByText("用密钥时先收起了这个页面").waitFor({ state: "attached" });
  expect(await page.locator("iframe").count()).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await d.owner.page.reload();
  await d.owner.own().locator("#sum:visible, #none:visible").waitFor();
});
