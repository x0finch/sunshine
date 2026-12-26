import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";
import type { Person } from "../src/people.ts";

const d = drill((d) => d.busy());
const path = () => new URL(d.owner.page.url()).pathname;
const top = () => d.owner.page.evaluate(() => Math.round(scrollY));
/** A phone so low that even a short page can be scrolled. */
const low = () => d.owner.page.setViewportSize({ width: 390, height: 420 });
const scrolled = async (to: number) => {
  await expect
    .poll(async () => {
      await d.owner.page.evaluate((y) => scrollTo(0, y), to);
      return top();
    })
    .toBe(to);
};
const back = () => d.owner.page.getByRole("link", { name: "返回" }).click();
const heading = (name: string | RegExp) =>
  d.owner.page.getByRole("heading", { name, level: 1 }).waitFor();

it("back leads to the page one came from, where it was left, and not in circles", async () => {
  await low();
  await d.owner.go("/notices");
  await d.owner.sees("已切换到");
  await scrolled(60);
  await d.owner.page.locator('main a[href="/strategies/call-buyer"]').first().click();
  await heading("BTC 看涨期权");
  expect(await top()).toBe(0);
  await back();
  await d.owner.page.waitForURL("**/notices");
  await expect.poll(top).toBe(60);
  // Opened by a message there is no page before it: then it is the one above.
  const pushed = await d.another();
  await pushed.go("/orders/1001");
  await pushed.page.getByRole("link", { name: "返回" }).click();
  await pushed.page.waitForURL("**/orders");
});

it("a place of the bar is found as it was left, and pressed again it goes to its start", async () => {
  await low();
  await d.owner.go("/notices");
  await d.owner.sees("已切换到");
  await scrolled(60);
  await d.owner.place("设置");
  await heading("设置");
  await d.owner.place("通知");
  await heading("通知");
  await expect.poll(top).toBe(60);
  await d.owner.place("通知");
  await expect.poll(top).toBe(0);
  expect(path()).toBe("/notices");
  // From a page under it, back to the place itself, and what was before that is before it still.
  await d.owner.place("总览");
  await d.owner.link(/BTC 看涨期权/);
  await heading("BTC 看涨期权");
  await d.owner.place("总览");
  await d.owner.page.waitForURL((u) => u.pathname === "/");
  await d.owner.page.goBack();
  await d.owner.page.waitForURL("**/notices");
});

it("going back while a sheet is open closes the sheet and stays on the page", async () => {
  await d.owner.go("/notices");
  await d.owner.place("设置");
  await d.owner.press("关于");
  const sheet = d.owner.page.getByRole("dialog", { name: "关于" });
  await sheet.waitFor();
  await d.owner.page.evaluate(() => history.back());
  await sheet.waitFor({ state: "hidden" });
  expect(path()).toBe("/settings");
  // A question that is not answered yet is put away the same.
  await d.owner.link(/^密钥/);
  await d.owner.ofKey("手机下单", "删除");
  const asks = d.owner.page.getByRole("dialog", { name: /^删除/ });
  await asks.waitFor();
  await d.owner.page.evaluate(() => history.back());
  await asks.waitFor({ state: "hidden" });
  expect(path()).toBe("/keys");
  await d.owner.page.evaluate(() => history.back());
  await d.owner.page.waitForURL("**/settings");
});

it("a page under another comes in and goes back the other way, and a place just stands there", async () => {
  await d.owner.page.addInitScript(() => {
    const drawn: string[] = [];
    Object.assign(window, { drawn });
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = (how) => {
      if (typeof how === "object") drawn.push(...((how?.types as string[] | undefined) ?? []));
      return start(how);
    };
  });
  const drawn = () =>
    d.owner.page.evaluate(() => (window as unknown as { drawn: string[] }).drawn.join(" "));
  await d.owner.go("/");
  await d.owner.link(/BTC 看涨期权/);
  await heading("BTC 看涨期权");
  await expect.poll(drawn).toBe("forward");
  await back();
  await d.owner.page.waitForURL((u) => u.pathname === "/");
  await expect.poll(drawn).toBe("forward back");
  await d.owner.place("通知");
  await heading("通知");
  expect(await drawn()).toBe("forward back");
  // Who asked the phone for less movement gets none.
  await d.owner.page.emulateMedia({ reducedMotion: "reduce" });
  await d.owner.place("总览");
  await d.owner.link(/BTC 看涨期权/);
  await heading("BTC 看涨期权");
  expect(await drawn()).toBe("forward back");
  await d.owner.page.emulateMedia({ reducedMotion: "no-preference" });
});

it("what a list said of a thing stands on its page before the rest is read", async () => {
  const { page } = d.owner;
  let come!: () => void;
  const held = new Promise<void>((done) => (come = done));
  await d.owner.go("/orders?tab=done");
  const order = page.getByRole("link", { name: /^订单.*#1001/ });
  await order.waitFor();
  await page.route(/\/api\/(orders|strategies|versions)\/./, async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  const reading = page.getByRole("status", { name: "正在读取" });
  await order.click();
  await heading(/看涨/);
  await d.owner.status("已成交");
  await reading.waitFor();
  await back();
  await page
    .getByRole("link", { name: /^代码.*v1/ })
    .first()
    .click();
  await heading(/./);
  await d.owner.status("使用中");
  await d.owner.place("总览");
  await d.owner.link(/BTC 看涨期权/);
  await heading("BTC 看涨期权");
  await d.owner.status("运行中");
  await d.shot(d.owner, "phone-known-before");
  come();
  await reading.waitFor({ state: "detached" });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

it("the key of the keyboard goes from field to field, and the last one is done", async () => {
  await d.owner.go("/keys?add=read");
  const field = (name: string) => d.owner.page.getByLabel(name);
  await field("API Key").press("Enter");
  expect(await field("Secret Key").evaluate((e) => e === document.activeElement)).toBe(true);
  expect(await field("Secret Key").getAttribute("enterkeyhint")).toBe("next");
  expect(await field("名字").getAttribute("enterkeyhint")).toBe("done");
});

it("on the home screen the page keeps its size, and in a browser it can be made larger", async () => {
  const touch = (p: Person) =>
    p.page.evaluate(() => getComputedStyle(document.documentElement).touchAction);
  await d.owner.go("/settings");
  expect(await touch(d.owner)).toBe("auto");
  const app = await d.another();
  await app.onHomeScreen();
  await app.go("/settings");
  expect(await touch(app)).toBe("pan-x pan-y");
  await heading("设置");
  const picked = (e: Element) => getComputedStyle(e).userSelect;
  expect(await d.owner.page.locator("h1").evaluate(picked)).toBe("none");
});
