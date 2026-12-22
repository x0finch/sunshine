// The whole system in a real browser. Each drill starts from where the one before left it, as a
// day of use would.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { mkdirSync } from "node:fs";
import type { Browser } from "playwright";
import { Agent, DESK, example, launch, Person, PHONE } from "../src/people.ts";
import { CONSOLE, SIGN, Stack } from "../src/stack.ts";

const s = new Stack();
let browser: Browser;
let owner: Person;
let agent: Agent;
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const shot = async (p: Person, name: string) => {
  if (shots) await p.page.screenshot({ path: `${shots}/${name}.png` });
};
const fast =
  (every: number, more: object = {}) =>
  (m: object) => ({ ...m, every, ...more });
const sideways = (p: Person) =>
  p.page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
/** The newest order waiting for a signature. */
async function next(): Promise<string> {
  await owner.go("/orders");
  const row = owner.page.getByRole("link", { name: /^#\d+/ }).first();
  await row.waitFor({ timeout: 60_000 });
  return /#(\d+)/.exec((await row.textContent())!)![1]!;
}
const command = (name: string | RegExp, yes = "确定") => owner.done(name, yes);

beforeAll(async () => {
  s.build();
  await s.start();
  browser = await launch(s);
  owner = await Person.open(browser, PHONE);
  await owner.setUp(s);
  s.startEngine();
  agent = new Agent(await owner.addAgent("claude"));
});
afterAll(async () => {
  await browser?.close();
  await s.stop();
});

afterEach(async (t) => {
  if (t.task.result?.state === "fail") {
    await shot(owner, "failed");
    console.log(owner.page.url(), owner.errors.slice(-5), s.log("engine").slice(-3000));
  }
});

it("an agent submits, the owner approves, signs on the phone, and the order fills", async () => {
  await agent.submit(example("okx"), "OKX 交易所包，只支持期权");
  await agent.submit(example("vol-watch", fast(2)), "监控 BTC 期权波动率");
  await agent.submit(example("call-buyer", fast(1)), "波动率低时买看涨期权");
  await owner.approve("okx@1");
  await owner.addKey("交易", "手机下单");
  await owner.addKey("只读", "日常查询");
  await owner.approve("vol-watch@1");
  await owner.go("/versions/call-buyer@1");
  await owner.page.getByRole("button", { name: "先选密钥" }).waitFor();
  await shot(owner, "phone-choose-key");
  await owner.approve("call-buyer@1", "手机下单");
  const id = await next();
  await owner.toSign(id);
  await owner.sees("签名的内容");
  await shot(owner, "phone-sign");
  await owner.press("签名并发送");
  await owner.status("已成交");
  expect((await s.okx()).sent).toBe(1);
});

it("the strategy's page shows its figures and its commands work", async () => {
  await owner.go("/strategies/vol-watch");
  await owner.sees("BTC 平值波动率");
  await owner.page.getByRole("img", { name: "BTC 隐含波动率" }).waitFor();
  await command("75%");
  expect(await owner.page.getByRole("button", { name: "75%" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  await shot(owner, "phone-watch");
  await owner.go("/strategies/call-buyer");
  await owner.sees("持仓中");
  await owner.page.getByRole("slider").focus();
  await owner.page.keyboard.press("ArrowRight");
  await command("改");
  await owner.sees("56%");
  await command("暂停开仓");
  await owner.sees("已暂停开仓");
  await shot(owner, "phone-strategy");
});

it("with the wrong finger nothing changes", async () => {
  await owner.finger(false);
  await owner.confirm("恢复开仓", "确定");
  await owner.sees("什么都没改");
  await owner.press("取消");
  await owner.sees("已暂停开仓");
  await owner.finger(true);
  await command("恢复开仓");
});

it("closing takes a second signature and gives the position up", async () => {
  await command("立即平仓");
  const id = await next();
  await owner.go(`/orders/${id}`);
  await owner.sees("2 → 0");
  await owner.sign(id);
  await owner.status("已成交");
  expect((await s.okx()).sent).toBe(2);
});

describe("when something goes wrong", () => {
  // A trader that asks again soon, so each drill has an order.
  beforeAll(async () => {
    const files = example("call-buyer", fast(1));
    files["strategy.py"] = files["strategy.py"]!.replaceAll(
      'ctx.memory.get("quiet_until", 0)',
      "0",
    );
    await agent.submit(files, "成交或作废后马上再看机会", "call-buyer@1");
    await owner.go("/versions/call-buyer@2");
    await owner.sees("和 v1 的差异");
    await shot(owner, "phone-version");
    await owner.approve("call-buyer@2");
  });

  it("no answer from the exchange: it looks, does not send again, then asks for a new signature", async () => {
    const id = await next();
    const { sent } = await s.okx({ mode: "lost_absent" });
    await owner.sign(id);
    await owner.status("只查询，不重发");
    await shot(owner, "phone-checking");
    await owner.page.getByRole("link", { name: "再签一次" }).waitFor({ timeout: 60_000 });
    expect((await s.okx({ mode: "fill" })).sent).toBe(sent + 1);
    await owner.sign(id);
    await owner.status("已成交");
    expect((await s.okx()).sent).toBe(sent + 2);
  });

  it("the engine dies with an order out: after the restart it finds the fill and sends nothing", async () => {
    await owner.go("/strategies/call-buyer");
    await command("立即平仓");
    const id = await next();
    const { sent } = await s.okx({ mode: "lost_filled", lookups_fail: true });
    await owner.sign(id);
    await owner.status("只查询，不重发");
    await s.kill("engine");
    await owner.sees("引擎离线", 60);
    await shot(owner, "phone-offline");
    await s.okx({ mode: "fill", lookups_fail: false });
    s.startEngine();
    await owner.status("已成交");
    expect((await s.okx()).sent).toBe(sent + 1);
  });

  it("an order changed on its way to the phone is not sent", async () => {
    const id = await next();
    const { sent } = await s.okx();
    s.tamper = (body) => body.replace(String.raw`\"sz\":\"2\"`, String.raw`\"sz\":\"9\"`);
    await owner.toSign(id);
    await owner.sees("9");
    await owner.press("签名并发送");
    await owner.sees("和引擎的建议单不一样");
    s.tamper = undefined;
    expect((await s.okx()).sent).toBe(sent);
  });

  it("stopped, nothing is sent; stopping needs no passkey and going on does", async () => {
    const id = await next();
    const { sent } = await s.okx();
    await owner.finger(false);
    await owner.press("切换侧栏");
    await owner.confirm("紧急停止", "停止");
    await owner.sees("已紧急停止");
    await owner.finger(true);
    await owner.toSign(id);
    await owner.press("签名并发送");
    await owner.sees("引擎不发送订单");
    expect((await s.okx()).sent).toBe(sent);
    await owner.go("/orders");
    await owner.press("切换侧栏");
    await owner.confirm("已紧急停止", "解除");
    await owner.sees("已解除紧急停止");
  });

  it("a phone that has nothing but the passkey opens the trade key", async () => {
    const id = await next();
    await owner.toSign(id);
    const stored = await owner.page.evaluate(async () => [
      ...Object.keys(localStorage),
      ...(await indexedDB.databases()).map((d) => d.name),
    ]);
    expect(stored).toEqual(["look"]);
    await owner.press("签名并发送");
    await owner.status("已成交");
  });

  it("the exchange says no: the reason is shown and the limit is free again", async () => {
    await owner.go("/strategies/call-buyer");
    await command("立即平仓");
    await s.okx({ mode: "no_fill" });
    await owner.sign(await next());
    await owner.status("没有成交");
    await owner.sees("这个价格没有人成交");
    await s.okx({ mode: "fill" });
  });
});

it("a key is renamed, and one in use cannot be removed", async () => {
  await owner.go("/keys");
  await owner.press("管理 日常查询");
  await owner.page.getByRole("menuitem", { name: "重命名" }).click();
  await owner.page.getByLabel("名字").fill("引擎查询");
  await owner.press("下一步");
  await owner.press("确定");
  await owner.sees("引擎查询");
  await owner.press("管理 引擎查询");
  await owner.page.getByRole("menuitem", { name: "移除" }).click();
  await owner.press("移除");
  await owner.sees("还在用它");
});

it("a version rolls back with a position open, and a bad one is banned for good", async () => {
  await owner.go("/strategies/call-buyer");
  await owner.sees("持仓中", 60);
  await owner.tab("版本");
  await owner.link(/^v1/);
  await command(/回退到/, "回退");
  await owner.go("/strategies/call-buyer");
  await owner.sees("运行中", 60);
  await owner.sees("持仓中");
  await owner.go("/versions/call-buyer@2");
  await owner.confirm("禁用", "禁用");
  await owner.sees("已禁用");
  expect(await owner.page.getByRole("button", { name: /回退到/ }).count()).toBe(0);
});

it("a viewer sees the same and can do nothing", async () => {
  await owner.go("/people");
  await owner.press("邀请");
  await owner.page.getByLabel("名字").fill("林晓");
  await owner.press("下一步");
  await owner.press("确定");
  await owner.sees("林晓 已添加");
  const link = (await owner.page.getByRole("dialog").locator("code").textContent())!;
  await shot(owner, "phone-invite");
  await owner.press("我已经存好了");
  const viewer = await Person.open(browser, DESK);
  await viewer.page.goto(link);
  await viewer.press("创建通行密钥");
  await viewer.sees("运行中");
  await viewer.go("/strategies/call-buyer");
  await viewer.sees("盈亏（美元）");
  await shot(viewer, "desk-viewer");
  for (const name of ["立即平仓", "暂停开仓", "管理", "紧急停止"])
    expect(await viewer.page.getByRole("button", { name }).count()).toBe(0);
  expect(await viewer.page.getByRole("tab", { name: "日志" }).count()).toBe(0);
  const refused = await viewer.page.evaluate(
    async () => (await fetch("/api/requests", { method: "POST", body: "{}" })).status,
  );
  expect(refused).toBe(403);
  await owner.go("/people");
  await owner.confirm("移除 林晓", "移除");
  await owner.sees("已移除");
  await viewer.go("/");
  await viewer.page.waitForURL("**/login**");
  await viewer.page.context().close();
});

it("an agent drives a strategy of its own, and the owner signs what comes of it", async () => {
  await agent.submit(example("idea-desk", fast(2)), "由 Agent 驱动，按你设的预算和次数提单");
  await owner.approve("idea-desk@1", "手机下单");
  await owner.go("/strategies/idea-desk");
  await owner.sees("运行中", 30);
  const orders = JSON.parse(await agent.call("read_orders")) as {
    shown: { request: { body: string } };
  }[];
  const { instId } = JSON.parse(orders[0]!.shown.request.body) as { instId: string };
  const say = (message: object) => agent.call("tell_strategy", { strategy: "idea-desk", message });
  expect(await say({ do: "nothing", why: "价格在区间中部，没有优势" })).toContain('"heard":true');
  await owner.sees("价格在区间中部，没有优势");
  await say({ do: "buy", why: "跨周波动率偏低", instrument: instId, size: "1" });
  const id = await next();
  await owner.go(`/orders/${id}`);
  await owner.sees("claude：跨周波动率偏低");
  await owner.sign(id);
  await owner.status("已成交");
  await owner.go("/strategies/idea-desk");
  await owner.sees(instId);
  await shot(owner, "phone-agent-strategy");
});

it("an agent removed is out at once", async () => {
  await owner.go("/people");
  await owner.confirm("移除 claude", "移除");
  await owner.sees("已移除");
  expect(await agent.call("list_strategies")).toContain("401");
});

it("taken off and put back", async () => {
  await owner.go("/strategies/vol-watch");
  await owner.press("管理");
  await owner.page.getByRole("menuitem", { name: "下线" }).click();
  await owner.press("确定");
  await owner.sees("已下线", 30);
  await owner.press("管理");
  await owner.page.getByRole("menuitem", { name: "重新上线" }).click();
  await owner.press("确定");
  await owner.sees("运行中", 30);
});

it("signed out and in again, one lands where one was going", async () => {
  await owner.go("/notices");
  await owner.press("切换侧栏");
  await owner.press("退出登录");
  await owner.page.waitForURL("**/login**");
  await shot(owner, "phone-login");
  await owner.go("/people");
  await owner.page.waitForURL("**/login**");
  await owner.press("用通行密钥登录");
  await owner.page.waitForURL(`${CONSOLE}/people`);
});

it("the console goes on a home screen, and comes back from it as the version last released", async () => {
  const cdp = await owner.page.context().newCDPSession(owner.page);
  await owner.go("/notices");
  await owner.page.getByRole("navigation", { name: "位置" }).waitFor();
  const { errors } = await cdp.send("Page.getAppManifest");
  expect(errors).toEqual([]);
  const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
  // The drills use a private window, which some builds of Chromium name as the one obstacle.
  const inTheWay = installabilityErrors.map((e) => e.errorId).filter((e) => e !== "in-incognito");
  expect(inTheWay).toEqual([]);

  // A mark of this very page: it is gone once the page was loaded anew.
  const comeBack = () =>
    owner.page.evaluate(() => {
      document.body.dataset.old = "";
      document.dispatchEvent(new Event("visibilitychange"));
    });
  const old = () => owner.page.locator("body[data-old]").count();
  await comeBack();
  await owner.page.waitForTimeout(1000);
  expect(await old()).toBe(1);

  const page = await owner.page.evaluate(async () => (await fetch("/")).text());
  const body = page.replace(/index-[\w-]+\.js/g, "index-newer.js");
  expect(body).not.toBe(page);
  await owner.page.route(`${CONSOLE}/`, (route) =>
    route.fulfill({ contentType: "text/html", body }),
  );
  // Not while a question is open.
  await owner.press("切换侧栏");
  await owner.press("紧急停止");
  await comeBack();
  await owner.page.waitForTimeout(1000);
  expect(await old()).toBe(1);
  await owner.press("取消");
  await owner.go("/notices");
  await owner.page.getByRole("navigation", { name: "位置" }).waitFor();
  await comeBack();
  await owner.page.locator("body[data-old]").waitFor({ state: "detached" });
  await owner.page.unroute(`${CONSOLE}/`);
});

it("every fill has one signature of the owner behind it", async () => {
  const orders = await owner.page.evaluate(async () => {
    const list = (await (await fetch("/api/orders")).json()) as { id: string; state: string }[];
    const filled = list.filter((o) => o.state === "filled");
    return Promise.all(
      filled.map(async (o) =>
        (
          (await (await fetch(`/api/orders/${o.id}`)).json()) as { steps: { event: string }[] }
        ).steps.map((t) => t.event),
      ),
    );
  });
  expect(orders.length).toBeGreaterThanOrEqual(5);
  for (const events of orders) {
    const [signed, sent] = ["SIGNED", "FILL_FOUND"].map(
      (e) => events.filter((x) => x === e).length,
    );
    expect(sent).toBe(1);
    // A second signature only after the engine had made sure the first came to nothing.
    expect(signed).toBe(1 + events.filter((x) => x === "NOT_FOUND" || x === "REFUSED").length);
  }
});

it("every page fits a phone and a desk, in every look", async () => {
  const desk = await Person.open(browser, DESK);
  await desk.page.context().addCookies(await owner.page.context().cookies());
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
  for (const p of [owner, desk])
    for (const look of ["graphite", "midnight", "light"])
      for (const path of pages) {
        await p.go("/notices");
        await p.page.evaluate((l) => localStorage.setItem("look", l), look);
        await p.go(path);
        await p.page.getByRole("navigation", { name: "位置" }).waitFor();
        await p.page.waitForLoadState("networkidle").catch(() => {});
        expect(`${path} ${await sideways(p)}`).toBe(`${path} false`);
        await shot(p, `${p === owner ? "phone" : "desk"}-${look}-${path.replace(/\W+/g, "_")}`);
      }
  await owner.page.goto(`${SIGN}/#keys/add`);
  await owner.sees("引擎指纹");
  expect(await sideways(owner)).toBe(false);
  await shot(owner, "phone-add-key");
  const unexpected = [...owner.errors, ...desk.errors].filter(
    (e) => !/status of (401|403|404|409|5\d\d)/.test(e),
  );
  expect(unexpected).toEqual([]);
});
