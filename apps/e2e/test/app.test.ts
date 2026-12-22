import { expect, it } from "vite-plus/test";
import { drill, eager, fast } from "../src/drill.ts";
import { DESK, example, type Person } from "../src/people.ts";
import { CONSOLE, SIGN } from "../src/stack.ts";

const d = drill(async (d) => {
  await d.trading();
  await d.agent.submit(example("vol-watch", fast(2)), "监控 BTC 期权波动率");
  await d.owner.approve("vol-watch@1");
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
  await d.agent.submit(eager({ every: 2 }), "慢一点再看机会", "call-buyer@1");
});
const sideways = (p: Person) =>
  p.page.evaluate(() => document.documentElement.scrollWidth > innerWidth);

it("the look is chosen from the menu and stays", async () => {
  const look = () => d.owner.page.evaluate(() => document.documentElement.dataset.look);
  for (const [name, value] of [
    ["浅色", "light"],
    ["午夜", "midnight"],
    ["石墨", "graphite"],
  ] as const) {
    await d.owner.go("/notices");
    await d.owner.press("切换侧栏");
    await d.owner.press(/^外观/);
    await d.owner.page.getByRole("menuitemcheckbox", { name }).click();
    expect(await look()).toBe(value);
    await d.owner.page.reload();
    await d.owner.page.getByRole("navigation", { name: "位置" }).waitFor();
    expect(await look()).toBe(value);
  }
});

it("a notice leads to its order, and an address that is none leads home", async () => {
  await d.owner.go("/notices");
  await d.owner.link("去审核");
  await d.owner.page.waitForURL("**/versions/**");
  await d.owner.go("/notices");
  await d.owner.link("看订单");
  await d.owner.page.waitForURL("**/orders/**");
  await d.owner.sees("经过");
  await d.owner.go("/nowhere");
  await d.owner.link("回总览");
  await d.owner.page.waitForURL(`${CONSOLE}/`);
  await d.owner.page.goto(`${SIGN}/#9999`);
  await d.owner.sees("没有这张订单");
  await d.owner.link("返回");
  await d.owner.page.waitForURL(`${CONSOLE}/orders`);
});

it("an action while the server is away leaves the page and works again after", async () => {
  await d.owner.go("/keys");
  await d.owner.sees("手机下单");
  d.s.consoleDown = true;
  await d.owner.press("管理 手机下单");
  await d.owner.page.getByRole("menuitem", { name: "重命名" }).click();
  await d.owner.page.getByLabel("名字").fill("我的手机");
  await d.owner.press("下一步");
  await d.owner.press("确定");
  await d.owner.sees(/服务出错|连不上/);
  await d.owner.sees("手机下单");
  d.s.consoleDown = false;
  await d.owner.page.waitForTimeout(3500);
  await d.owner.sees("手机下单");
});

it("what is done rarely waits for the pointer on a desk", async () => {
  const desk = await d.open(DESK);
  await desk.page.context().addCookies(await d.owner.page.context().cookies());
  await desk.go("/keys");
  const more = desk.page.getByRole("button", { name: "管理 手机下单" });
  const opacity = () => more.evaluate((e) => getComputedStyle(e).opacity);
  await more.waitFor();
  expect(await opacity()).toBe("0");
  await desk.page.getByText("手机下单").hover();
  await expect.poll(opacity).toBe("1");
});

it("the venue in use is found from the overview, with its other versions", async () => {
  await d.owner.go("/");
  await d.owner.sees(/已占用 \$\d+（上限 \$500）/);
  await d.owner.link(/^OKX/);
  await d.owner.page.waitForURL(/\/versions\/okx(@|%40)1$/);
  await d.owner.sees("交易所包");
});

it("without the server the console says so and recovers by itself", async () => {
  await d.owner.go("/");
  await d.owner.sees("运行中");
  d.s.consoleDown = true;
  await d.owner.status("连不上服务");
  d.s.consoleDown = false;
  await d.owner.page
    .getByRole("status")
    .filter({ hasText: "连不上服务" })
    .waitFor({ state: "detached", timeout: 60_000 });
});

it("the console goes on a home screen, and comes back from it as the version last released", async () => {
  const cdp = await d.owner.page.context().newCDPSession(d.owner.page);
  await d.owner.go("/notices");
  await d.owner.page.getByRole("navigation", { name: "位置" }).waitFor();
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
  // Not while a question is open.
  await d.owner.press("切换侧栏");
  await d.owner.press("紧急停止");
  await comeBack();
  await d.owner.page.waitForTimeout(1000);
  expect(await old()).toBe(1);
  await d.owner.press("取消");
  await d.owner.go("/notices");
  await d.owner.page.getByRole("navigation", { name: "位置" }).waitFor();
  await comeBack();
  await d.owner.page.locator("body[data-old]").waitFor({ state: "detached" });
  await d.owner.page.unroute(`${CONSOLE}/`);
});

it("every page fits a phone and a desk, in every look", async () => {
  const desk = await d.open(DESK);
  await desk.page.context().addCookies(await d.owner.page.context().cookies());
  const pages = [
    "/",
    "/orders",
    "/orders/1001",
    "/strategies/call-buyer",
    "/strategies/vol-watch",
    "/versions/call-buyer@2",
    "/notices",
    "/keys",
    "/people",
  ];
  for (const p of [d.owner, desk])
    for (const look of ["graphite", "midnight", "light"])
      for (const path of pages) {
        await p.go("/notices");
        await p.page.evaluate((l) => localStorage.setItem("look", l), look);
        await p.go(path);
        await p.page.getByRole("navigation", { name: "位置" }).waitFor();
        await p.page.waitForLoadState("networkidle").catch(() => {});
        expect(`${path} ${await sideways(p)}`).toBe(`${path} false`);
        await d.shot(p, `${p === d.owner ? "phone" : "desk"}-${look}-${path.replace(/\W+/g, "_")}`);
      }
  await d.owner.page.goto(`${SIGN}/#keys/add`);
  await d.owner.sees("引擎指纹");
  expect(await sideways(d.owner)).toBe(false);
  await d.shot(d.owner, "phone-add-key");
});
