import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { expect, it } from "vite-plus/test";
import { drill, eager, fast } from "../src/drill.ts";
import { DESK, example, type Person } from "../src/people.ts";
import { CONSOLE } from "../src/stack.ts";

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

it("the push trial tells a browser that cannot, and encrypts for a phone that can", async () => {
  const { page } = d.owner;
  await d.owner.go("/settings");
  await page.evaluate(() => Reflect.deleteProperty(window, "pushManager"));
  await d.owner.press(/^推送试验/);
  await d.owner.sees("从 iPhone 主屏幕打开 Sunshine 再试");

  // A phone as Safari has it: Chromium gives a page no `pushManager` of its own.
  const phone = createECDH("prime256v1");
  const auth = randomBytes(16);
  const keys = {
    p256dh: phone.generateKeys("base64url"),
    auth: auth.toString("base64url"),
  };
  await page.evaluate((keys) => {
    Notification.requestPermission = () => Promise.resolve("granted");
    const made = { toJSON: () => ({ endpoint: "https://web.push.apple.com/phone", keys }) };
    const pushManager = {
      getSubscription: () => Promise.resolve(null),
      subscribe: () => Promise.resolve(made),
    };
    Object.assign(window, { pushManager });
  }, keys);
  const sent = page.waitForRequest("**/api/push");
  // Not on to Apple from here.
  await page.route("**/api/push", (r) => r.fulfill({ json: { ok: true } }));
  await d.owner.press(/^推送试验/);
  const { authorization, body } = (await sent).postDataJSON() as Record<string, string>;
  await d.owner.sees("推送已发出");
  await d.shot(d.owner, "phone-push");
  await page.unroute("**/api/push");

  // Read as the phone would: https://www.rfc-editor.org/rfc/rfc8291
  const bytes = Buffer.from(body!, "base64url");
  const [salt, theirs, sealed] = [
    bytes.subarray(0, 16),
    bytes.subarray(21, 86),
    bytes.subarray(86),
  ];
  const hkdf = (key: Buffer, salt: Buffer, info: Buffer | string, n: number) =>
    Buffer.from(hkdfSync("sha256", key, salt, info, n));
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), phone.getPublicKey(), theirs]);
  const secret = hkdf(phone.computeSecret(theirs), auth, info, 32);
  const open = createDecipheriv(
    "aes-128-gcm",
    hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16),
    hkdf(secret, salt, "Content-Encoding: nonce\0", 12),
  );
  open.setAuthTag(sealed.subarray(-16));
  const text = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]).toString();
  expect(JSON.parse(text.slice(0, text.indexOf("\u0002")))).toMatchObject({
    web_push: 8030,
    notification: { title: "Sunshine 推送试验", navigate: `${CONSOLE}/notices` },
  });
  // Signed by the key the phone was asked to take: https://www.rfc-editor.org/rfc/rfc8292
  const [, head, claims, mark, k] = /^vapid t=(.+)\.(.+)\.(.+), k=(.+)$/.exec(authorization!)!;
  const point = Buffer.from(k!, "base64url");
  const [x, y] = [point.subarray(1, 33), point.subarray(33)].map((b) => b.toString("base64url"));
  const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: x!, y: y! } });
  const by = { key, dsaEncoding: "ieee-p1363" } as const;
  const said = Buffer.from(`${head}.${claims}`);
  expect(verify("sha256", said, by, Buffer.from(mark!, "base64url"))).toBe(true);
  expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({
    aud: "https://web.push.apple.com",
    sub: CONSOLE,
  });
});

it("every menu lies over the button it grew out of", async () => {
  const page = d.owner.page;
  for (const [path, name] of [
    ["/settings", /^外观：/],
    ["/people", "添加"],
  ] as const) {
    await d.owner.go(path);
    const button = page.getByRole("button", { name, exact: true });
    // Not the dim one that keeps its place while the page reads.
    await button.click({ trial: true });
    const at = (await button.boundingBox())!;
    await button.click();
    const menu = page.getByRole("menu");
    await menu.waitFor();
    await page.waitForTimeout(800);
    const over = (await menu.boundingBox())!;
    const middle = at.y + at.height / 2;
    expect(over.y).toBeLessThan(middle);
    expect(over.y + over.height).toBeGreaterThan(middle);
    await d.shot(d.owner, `phone-menu${path.replace("/", "-")}`);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
  }
});

it("a finger that slid off the bar goes nowhere, and one that stayed goes there", async () => {
  const page = d.owner.page;
  await d.owner.go("/");
  const to = page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "通知" });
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
  await page.getByRole("button", { name: /^交易密钥：/ }).waitFor();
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

it("an action while the server is away leaves the page and works again after", async () => {
  await d.owner.go("/keys");
  await d.owner.sees("手机下单");
  d.s.consoleDown = true;
  await d.owner.ofKey("手机下单", "重命名");
  await d.owner.page.getByLabel("名字").fill("我的手机");
  await d.owner.press("保存");
  await d.owner.sees(/服务出错|连不上/);
  await d.owner.sees("手机下单");
  d.s.consoleDown = false;
  await d.owner.page.waitForTimeout(3500);
  await d.owner.sees("手机下单");
});

it("the overview says what there is in its own coin, and the day pointed at", async () => {
  await d.owner.go("/");
  const row = d.owner.page.getByRole("link", { name: /BTC 看涨期权/ });
  await row.getByText(/^0\.0\d+ BTC$/).waitFor();
  const has = await row.getByText(/^0\.0\d+ BTC$/).textContent();
  // One strategy counts in BTC: all there is in BTC is what it has.
  await d.owner.page.getByRole("region", { name: "资金" }).getByText(has!).waitFor();
  await d.owner.page.getByRole("img", { name: "BTC 资金历史，30 天" }).waitFor();
  await d.owner.press("7 天");
  await d.owner.page.getByRole("img", { name: "BTC 资金历史，7 天" }).waitFor();
  await d.owner.link(/BTC 看涨期权/);
  await d.owner.page.getByRole("region", { name: "资金" }).getByText(has!).waitFor();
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
  // Not while a question is open.
  await d.owner.go("/keys");
  await d.owner.ofKey("手机下单", "删除");
  await d.owner.page.evaluate(() => void (document.body.dataset.old = ""));
  await comeBack();
  await d.owner.page.waitForTimeout(1000);
  expect(await old()).toBe(1);
  await d.owner.press("取消");
  await d.owner.go("/notices");
  await d.owner.page.getByRole("navigation", { name: "主导航" }).waitFor();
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
    "/settings",
    "/orders?tab=all",
    "/strategies/call-buyer?tab=versions",
  ];
  for (const p of [d.owner, desk])
    for (const look of ["dark", "light"])
      for (const path of pages) {
        await p.go("/notices");
        await p.page.evaluate((l) => localStorage.setItem("look", l), look);
        await p.go(path);
        // An open sheet hides the rest of the page from a screen reader, the bar with it.
        await (
          path.endsWith("tab=versions")
            ? p.page.getByRole("dialog", { name: "历史版本" })
            : p.page.getByRole("navigation", { name: "主导航" })
        ).waitFor();
        await p.page.waitForLoadState("networkidle").catch(() => {});
        expect(`${path} ${await sideways(p)}`).toBe(`${path} false`);
        await d.shot(p, `${p === d.owner ? "phone" : "desk"}-${look}-${path.replace(/\W+/g, "_")}`);
      }
  await d.owner.go("/keys?add=trade");
  await d.owner.sees("交易，你下单时签名用");
  expect(await sideways(d.owner)).toBe(false);
  await d.shot(d.owner, "phone-add-key");
});

it("names as long as they may be leave a page its width and a row its state", async () => {
  const long = "很长的名字".repeat(8);
  await d.owner.go("/keys");
  await d.owner.ofKey("日常查询", "重命名");
  await d.owner.page.getByLabel("名字").fill(long);
  await d.owner.press("保存");
  await d.owner.sees(/已改名/);
  await d.owner.go("/versions/call-buyer@2");
  await d.owner.page.getByRole("button", { name: /^只读密钥：.*很长的名字/ }).waitFor();
  expect(await sideways(d.owner)).toBe(false);
  await d.shot(d.owner, "phone-long-key");
  await d.agent.submit(example("vol-watch", fast(2, { name: long })), "换个名字", "vol-watch@1");
  await d.owner.go("/orders");
  const row = d.owner.page.getByRole("link", { name: new RegExp(long) });
  await row.waitFor();
  const [whole, state] = await Promise.all([
    row.boundingBox(),
    row.getByText("待审核", { exact: true }).boundingBox(),
  ]);
  expect(state!.x + state!.width).toBeLessThanOrEqual(whole!.x + whole!.width - 20);
  await d.shot(d.owner, "phone-long-name");
});
