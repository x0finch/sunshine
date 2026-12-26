import type { Board } from "@sunshine/shared/views";
import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";
import { CONSOLE } from "../src/stack.ts";

const d = drill((d) => d.busy());

it("the look is chosen in the settings and stays", async () => {
  const look = () => d.owner.page.evaluate(() => document.documentElement.dataset.look);
  for (const [name, value] of [
    ["浅色", "light"],
    ["深色", "dark"],
  ] as const) {
    await d.owner.go("/settings");
    await d.owner.pick("外观", name);
    expect(await look()).toBe(value);
    await d.owner.page.reload();
    await d.owner.page.getByRole("navigation", { name: "主导航" }).waitFor();
    expect(await look()).toBe(value);
  }
  // Left to the phone, it follows the phone, also while the page is open.
  await d.owner.go("/settings");
  await d.owner.pick("外观", "跟随系统");
  for (const scheme of ["dark", "light"] as const) {
    await d.owner.page.emulateMedia({ colorScheme: scheme });
    await expect.poll(look).toBe(scheme);
  }
  await d.owner.pick("外观", "深色");
});

it("a look that was chosen is drawn before the app is there, and the phone's bar takes it", async () => {
  const page = d.owner.page;
  const look = () => page.evaluate(() => document.documentElement.dataset.look);
  const bar = () => page.locator("meta[name=theme-color]").getAttribute("content");
  await d.owner.go("/settings");
  const dark = await bar();
  await d.owner.pick("外观", "浅色");
  const light = await bar();
  expect(light).not.toBe(dark);
  let come!: () => void;
  const held = new Promise<void>((done) => (come = done));
  await page.route("**/*.js", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${CONSOLE}/settings`, { waitUntil: "commit" });
  await expect.poll(look).toBe("light");
  expect(await page.getByRole("navigation", { name: "主导航" }).count()).toBe(0);
  come();
  await page.getByRole("navigation", { name: "主导航" }).waitFor();
  await page.unroute("**/*.js");
  expect(await bar()).toBe(light);
  await d.owner.pick("外观", "深色");
  expect(await bar()).toBe(dark);
});

it("a second tap on the round button stops nothing, and stopping asks first", async () => {
  const page = d.owner.page;
  const posted: string[] = [];
  const hear = (r: { method(): string; postData(): string | null }) =>
    r.method() === "POST" && posted.push(r.postData() ?? "");
  page.on("request", hear);
  await d.owner.go("/");
  const more = page.getByRole("button", { name: "更多" });
  await more.waitFor();
  const box = (await more.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  const stop = page.getByRole("menuitem", { name: "紧急停止" });
  const dialog = page.getByRole("dialog");
  for (const gap of [80, 200, 350]) {
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(gap);
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(1000);
    // By how soon it came, it chose the item, closed the menu or was not taken at all.
    if (await dialog.isVisible()) await dialog.getByRole("button", { name: "取消" }).click();
    else if (await stop.isVisible()) await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await stop.waitFor({ state: "hidden" });
  }
  await page.waitForTimeout(1000);
  page.off("request", hear);
  expect(posted.filter((body) => body.includes("stop"))).toEqual([]);
  expect(await page.getByRole("status").filter({ hasText: "紧急停止" }).count()).toBe(0);
  // One tap opens it where the button was.
  await page.touchscreen.tap(x, y);
  await stop.waitFor();
  expect((await stop.boundingBox())!.y).toBeLessThan(box.y + box.height);
  await d.shot(d.owner, "phone-more");
  await stop.click();
  await page.getByRole("dialog", { name: "紧急停止？" }).waitFor();
  await d.shot(d.owner, "phone-stop");
  await page.getByRole("dialog").getByRole("button", { name: "取消" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
});

it("a menu lies over the button it grew out of, and a list of values hangs from what it sets", async () => {
  const page = d.owner.page;
  for (const [path, role, name] of [
    ["/settings", "combobox", "外观"],
    ["/people", "button", "添加"],
  ] as const) {
    await d.owner.go(path);
    const button = page.getByRole(role, { name, exact: true });
    // Not the dim one that keeps its place while the page reads.
    await button.click({ trial: true });
    const at = (await button.boundingBox())!;
    await button.click();
    const menu = page.getByRole(role === "combobox" ? "listbox" : "menu");
    await menu.waitFor();
    await page.waitForTimeout(800);
    const over = (await menu.boundingBox())!;
    const middle = at.y + at.height / 2;
    expect(over.y < middle).toBe(role === "button");
    expect(over.y > at.y + at.height).toBe(role === "combobox");
    expect(over.y + over.height).toBeGreaterThan(middle);
    await d.shot(d.owner, `phone-menu${path.replace("/", "-")}`);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
  }
});

it("a finger that slid off the bar goes nowhere, and one that stayed goes there", async () => {
  const page = d.owner.page;
  await d.owner.go("/");
  const to = page.getByRole("navigation", { name: "主导航" }).getByRole("tab", { name: "通知" });
  await to.waitFor();
  const box = (await to.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 300, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(600);
  expect(new URL(page.url()).pathname).toBe("/");
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForURL("**/notices");
});

it("what is read late moves nothing that is there already", async () => {
  const page = d.owner.page;
  // The keys come when the drill lets them, however long the page took to open.
  let come = () => {};
  let held = Promise.resolve();
  const hold = () => {
    held = new Promise<void>((done) => (come = done));
  };
  await page.route("**/api/keys", async (route) => {
    await held;
    // One still held when the drill is over is let go with it.
    await route.continue().catch(() => {});
  });
  const reading = page.getByRole("status", { name: "正在读取" }).first();
  const width = async () =>
    (await page.getByRole("navigation", { name: "主导航" }).boundingBox())!.width;
  // The bar is as wide before the keys came as after: the place to add one is kept.
  hold();
  await d.owner.go("/keys");
  await reading.waitFor();
  expect(await page.getByRole("button", { name: "添加密钥" }).isDisabled()).toBe(true);
  const before = await width();
  come();
  await d.owner.sees("手机下单");
  expect(await width()).toBe(before);
  // A version to approve names the keys it needs from the start, and what follows stays.
  hold();
  await d.owner.go("/versions/call-buyer@2");
  await d.owner.sees("交易密钥");
  await reading.waitFor();
  const below = page.getByText(/^和 v1 的差异$/);
  const at = (await below.boundingBox())!.y;
  come();
  await d.owner.picked("交易密钥").waitFor();
  expect((await below.boundingBox())!.y).toBe(at);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

it("a notice leads to its order, and an address that is none leads home", async () => {
  await d.owner.go("/notices");
  await d.owner.link(/已成交/);
  await d.owner.page.waitForURL("**/orders/**");
  await d.owner.sees("动态");
  await d.owner.go("/nowhere");
  await d.owner.link("回总览");
  await d.owner.page.waitForURL(`${CONSOLE}/`);
  await d.owner.go(`/orders/9999?sign=true`);
  await d.owner.sees("没有这张订单");
});

it("the overview says what there is in its own coin, and the day pointed at", async () => {
  await d.owner.go("/");
  const row = d.owner.page.getByRole("link", { name: /BTC 看涨期权/ });
  await row.getByText(/^0\.0\d+ BTC$/).waitFor();
  const has = await row.getByText(/^0\.0\d+ BTC$/).textContent();
  // One strategy counts in BTC: all there is in BTC is what it has.
  await d.owner.page.getByRole("region", { name: "资金" }).getByText(has!).waitFor();
  const days = Array.from({ length: 12 }, (_, i) => 0.03 + i / 1000);
  await d.owner.past({}, { "call-buyer": days });
  await d.owner.go("/");
  await d.owner.page.getByRole("img", { name: "BTC 资金历史，30 天" }).waitFor();
  await d.owner.press("7 天");
  const chart = d.owner.page.getByRole("img", { name: "BTC 资金历史，7 天" });
  await chart.waitFor();
  const box = (await chart.boundingBox())!;
  await d.owner.page.mouse.move(box.x + 1, box.y + box.height / 2);
  await d.owner.sees("0.03500 BTC");
  await d.owner.page.getByRole("heading", { name: /^\d+ 月 \d+ 日$/, level: 1 }).waitFor();
  await d.owner.page.mouse.move(0, 0);
  await d.owner.link(/BTC 看涨期权/);
  await d.owner.page.getByRole("region", { name: "资金" }).getByText(has!).waitFor();
  await d.owner.page.getByRole("img", { name: "资金历史，30 天" }).waitFor();
  await d.owner.page.unrouteAll({ behavior: "wait" });
});

it("in the first week the overview draws every coin by the hour, each an area of its own", async () => {
  const { page } = d.owner;
  await d.owner.past({
    "call-buyer": [0.031, 0.0312, 0.0377, 0.0405, 0.0366, 0.0368],
    "vol-watch": [900, 950, 940, 1000],
  });
  // A second one with funds, in a coin of its own.
  const board = await page.evaluate(
    async () => (await (await fetch("/api/board")).json()) as Board,
  );
  const other = board.strategies.find((s) => s.id === "vol-watch")!;
  other.funds = { metric: "funds", coin: "USDT", now: 1010 };
  await page.route("**/api/board", (route) => route.fulfill({ json: board }));
  await d.owner.go("/");
  const chart = page.getByRole("img", { name: "BTC、USDT 资金历史，按小时" });
  await chart.waitFor();
  await d.shot(d.owner, "phone-overview-hours");
  expect(await chart.locator("g").count()).toBe(2);
  await d.owner.sees("1,010.00 USDT");
  // Pointed at, both are that hour's, and the one that is younger was not there yet.
  const box = (await chart.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
  await d.owner.sees("0.04050 BTC");
  await d.owner.sees("950.00 USDT");
  await page.getByRole("heading", { name: /^\d+ 月 \d+ 日 \d+ 点$/, level: 1 }).waitFor();
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await d.owner.sees("— USDT");
  await page.mouse.move(0, 0);
  await page.unrouteAll({ behavior: "wait" });
});

it("strategies taken off are listed when asked for", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.chosen("下线", "确定");
  await d.owner.go("/");
  await d.owner.sees("运行中策略");
  expect(await d.owner.page.getByRole("link", { name: /期权波动率监控/ }).count()).toBe(0);
  await d.owner.menu("已下线", "过滤策略");
  await d.owner.sees("已下线策略");
  await d.owner.link(/期权波动率监控/);
  // The list has a "更多" of its own, there until the strategy's page has come.
  await d.owner.page.getByRole("heading", { name: "期权波动率监控", level: 1 }).waitFor();
  await d.owner.chosen("重新上线", "确定");
});

it("what asks for a decision waits among the approvals and is no news", async () => {
  await d.owner.go("/notices");
  await d.owner.sees("已切换到");
  expect(await d.owner.page.getByText(/待审核|待签名|再签一次/).count()).toBe(0);
  // Telegram gets it all the same, each laid out as what it is.
  const { telegram } = await d.s.okx();
  expect(telegram.find((t) => /^📝 <b>.+ 待审核<\/b>/.test(t))).toContain("<blockquote>");
  expect(telegram.find((t) => /^✍️ <b>.+ 开仓待签名<\/b>/.test(t))).toContain("平台没有核对");
});

it("what was read goes below the line, on its own or all at once", async () => {
  await d.owner.go("/notices");
  await d.owner.sees("已切换到");
  /** How many messages stand above the line that the engine is there, which lead nowhere. */
  const unread = async () =>
    (await d.owner.page.locator("main").innerText()).split("以下已读")[0]!.split("引擎连上了")
      .length - 1;
  const before = await unread();
  expect(before).toBeGreaterThan(0);
  await d.owner.press(/引擎连上了/);
  await d.owner.sees("以下已读");
  expect(await unread()).toBe(before - 1);
  await d.owner.menu("全部标为已读");
  await d.owner.page.getByText("以下已读").waitFor({ state: "detached" });
});

it("what was decided is kept apart from what waits, orders and code alike", async () => {
  await d.owner.go("/orders");
  await d.owner.tab("已处理");
  await d.owner.page.getByRole("link", { name: /^订单.*#1001.*已成交/ }).waitFor();
  await d.owner.page
    .getByRole("link", { name: /^代码.*v1.*使用中/ })
    .first()
    .waitFor();
  expect(await d.owner.page.getByText(/待签名|待审核/).count()).toBe(0);
});

it("the console goes on a home screen, and comes back from it as the version last released", async () => {
  const cdp = await d.owner.page.context().newCDPSession(d.owner.page);
  await d.owner.go("/notices");
  await d.owner.page.getByRole("navigation", { name: "主导航" }).waitFor();
  const { errors } = await cdp.send("Page.getAppManifest");
  expect(errors).toEqual([]);
  const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
  // The drills use a private window, which some builds of Chromium name as the one obstacle.
  const inTheWay = installabilityErrors.map((e) => e.errorId).filter((e) => e !== "in-incognito");
  expect(inTheWay).toEqual([]);

  // A mark of this very page: it is gone once the page was loaded anew.
  const comeBack = () =>
    d.owner.page.evaluate(() => {
      document.body.dataset.old = "";
      document.dispatchEvent(new Event("visibilitychange"));
    });
  const old = () => d.owner.page.locator("body[data-old]").count();
  await comeBack();
  await d.owner.page.waitForTimeout(1000);
  expect(await old()).toBe(1);

  const page = await d.owner.page.evaluate(async () => (await fetch("/")).text());
  const body = page.replace(/index-[\w-]+\.js/g, "index-newer.js");
  expect(body).not.toBe(page);
  await d.owner.page.route(`${CONSOLE}/`, (route) =>
    route.fulfill({ contentType: "text/html", body }),
  );
  // Not under who is reading, nor while a question is open: it comes with the next page.
  await d.owner.go("/keys");
  await d.owner.ofKey("手机下单", "删除");
  await comeBack();
  await d.owner.page.waitForTimeout(1000);
  expect(await old()).toBe(1);
  await d.owner.press("取消");
  await d.owner.page.getByRole("dialog").waitFor({ state: "hidden" });
  expect(await old()).toBe(1);
  await d.owner.place("通知");
  await d.owner.page.locator("body[data-old]").waitFor({ state: "detached" });
  await d.owner.page.waitForURL("**/notices");
  await d.owner.page.unroute(`${CONSOLE}/`);
});
