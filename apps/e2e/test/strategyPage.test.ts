// A strategy's page as it stands while it holds a position: what its own page draws and may ask for,
// its figures, and the sheet of what can be done with it. Nothing here is asked of the engine.
import { expect, it } from "vite-plus/test";
import { pages } from "../src/drill.ts";

const d = pages("holding");
const colourOf = () =>
  d.owner
    .own()
    .locator("body")
    .evaluate((e) => getComputedStyle(e).color);

it("a chart of its own follows the finger, in the colours of the look chosen", async () => {
  await d.owner.go("/strategies/call-buyer");
  const own = d.owner.own();
  // The chart says in its name what comes of the price pointed at: to hold it to the end, and to
  // sell it today.
  const chart = own.getByRole("img", { name: /盈亏图/ });
  const said = () => chart.getAttribute("aria-label");
  await expect.poll(said).toMatch(/持有到期[亏赚] [\d.]+ BTC，现在卖出大约[亏赚] [\d.]+ BTC/);
  await own.getByText("最多亏 0.001 BTC").waitFor();
  await own.getByText("平值波动率 53%，低于你设的 55%").waitFor();
  await d.shot(d.owner, "phone-own-page");
  const [was, line] = [await said(), own.locator(".here")];
  const at = await line.getAttribute("x1");
  // Pointed at, it says what comes of the price there: nothing beside it is to be moved.
  const box = (await chart.boundingBox())!;
  await chart.hover({ position: { x: box.width - 12, y: box.height / 2 } });
  expect(await own.getByRole("slider").count()).toBe(0);
  expect(await said()).not.toBe(was);
  expect(await line.getAttribute("x1")).not.toBe(at);
  // The page is as high as what it holds: nothing in it scrolls by itself.
  const room = await own
    .locator("html")
    .evaluate((e) => [e.scrollHeight - e.clientHeight, e.scrollWidth - e.clientWidth]);
  expect(room).toEqual([0, 0]);

  const dark = await colourOf();
  await d.owner.page.evaluate(() => {
    document.documentElement.dataset.look = "light";
    document.documentElement.classList.remove("dark");
  });
  await expect.poll(colourOf).not.toBe(dark);
  expect(await colourOf()).toBe(
    await d.owner.page.evaluate(() => getComputedStyle(document.body).color),
  );
  await d.shot(d.owner, "phone-own-page-light");
});

it("what it is not allowed to ask for is dropped", async () => {
  await d.owner.go("/strategies/call-buyer");
  const own = d.owner.own();
  await own.getByRole("button", { name: "平一半" }).waitFor();
  const frame = d.owner.page.frames().find((f) => f.url().includes("page.strategies.test"))!;
  await frame.evaluate(() => {
    const say = (it: unknown) => parent.postMessage(it, "*");
    for (const [name, input] of [
      ["look", {}],
      ["takeOff", {}],
      ["close", { share: 7 }],
      ["close", { other: 10 }],
      ["set", { funds: 1 }],
      ["set", {}],
      ["toString", {}],
    ])
      say({ says: "dispatch", name, input });
    say("nonsense");
    say({ says: "dispatch", name: 1 });
  });
  await d.owner.page.waitForTimeout(500);
  expect(await d.owner.page.getByRole("dialog").count()).toBe(0);
  await frame.evaluate(() =>
    parent.postMessage({ says: "dispatch", name: "set", input: { takeProfit: 30 } }, "*"),
  );
  await d.owner.page.getByRole("dialog").getByText("现在 50%").waitFor();
  await d.shot(d.owner, "phone-asks-to-set");
  await d.owner.press("取消");
});

it("one that was only left in a hurry is no page that hung", async () => {
  await d.owner.go("/strategies/call-buyer");
  // At any moment, the one between a question and its answer included.
  for (const ms of [0, 300, 1200]) {
    await d.owner.page.locator("iframe").waitFor();
    await d.owner.page.waitForTimeout(ms);
    await d.owner.page.reload();
  }
  await d.owner.own().locator("#sum:visible, #none:visible").waitFor();
  expect(await d.owner.page.getByText("这个页面上次卡住了").count()).toBe(0);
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
it("what a strategy did is read before what is set, and a first hour draws no history", async () => {
  await d.owner.past({ "call-buyer": [1] });
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.page.getByRole("link", { name: /#\d{4,}/ }).waitFor();
  const titles = await d.owner.page.getByRole("heading", { level: 2 }).allTextContents();
  expect(titles).toEqual(["订单"]);
  const top = async (l: ReturnType<typeof d.owner.page.locator>) => (await l.boundingBox())!.y;
  const own = d.owner.page.getByRole("region", { name: "策略自己的页面" });
  expect(await top(own)).toBeLessThan(
    await top(d.owner.page.getByRole("heading", { name: "订单" })),
  );
  const funds = d.owner.page.getByRole("region", { name: "资金" });
  await funds.getByText("BTC").waitFor();
  expect(await funds.getByRole("img").count()).toBe(0);
  // When it last worked is always said; how long ago, nothing says here, where no engine runs.
  await d.owner.sees(/更新$/);
});

it("in its first week the funds are drawn by the hour, and the hour pointed at is told", async () => {
  await d.owner.past({ "call-buyer": [0.031, 0.0312, 0.0377, 0.0405, 0.0366, 0.0368] });
  await d.owner.go("/strategies/call-buyer");
  const funds = d.owner.page.getByRole("region", { name: "资金" });
  const chart = funds.getByRole("img", { name: "资金历史，按小时" });
  await chart.waitFor();
  await d.shot(d.owner, "phone-funds-hours");
  // The whole of it is one week at most, so there are no days to choose from.
  expect(await funds.getByRole("radiogroup", { name: "时间范围" }).count()).toBe(0);
  const box = (await chart.boundingBox())!;
  await d.owner.page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
  await funds.getByText("0.04050 BTC").waitFor();
  await funds.getByText(/月 \d+ 日 \d+ 点/).waitFor();
  await d.owner.page.mouse.move(0, 0);
  await d.owner.page.unrouteAll({ behavior: "wait" });
});

it("what is done with a strategy is one sheet: a page under its list comes in beside it, and the sheet is led to its height", async () => {
  const { page } = d.owner;
  const sheet = page.getByRole("dialog");
  // Come to from the overview, so that there is a page to go back to.
  await d.owner.go("/");
  await d.owner.link(/BTC 看涨期权/);
  await page.waitForURL("**/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.press("更多");
  const list = sheet.getByRole("button", { name: "历史版本" });
  await list.waitFor();
  await page.waitForTimeout(800);
  // Its own buttons and what is set first, what the platform has for every strategy next, and
  // taking it off last.
  const lines = await sheet.getByRole("button").allTextContents();
  expect(lines).toEqual([
    "平仓",
    "参数",
    "刷新",
    "暂停开仓",
    "更换密钥",
    "运行记录",
    "历史版本",
    "日志",
    "下线",
  ]);
  await d.shot(d.owner, "phone-strategy-menu");

  /** The height at every frame until the page has come and it stands still, and how far the page was
   * from its place. */
  const film = () =>
    sheet.evaluate(
      (e) =>
        new Promise<{ heights: number[]; at: number[]; aside: number[] }>((done) => {
          const first = (e as HTMLElement).offsetHeight;
          const seen = { heights: [first], at: [performance.now()], aside: [] as number[] };
          (e as HTMLElement).dataset.filmed = "";
          let still = 0;
          const look = () => {
            const now = (e as HTMLElement).offsetHeight;
            const leaf = e.querySelector(".sheet-leaf");
            if (leaf)
              seen.aside.push(Math.abs(new DOMMatrix(getComputedStyle(leaf).transform).m41));
            still = now === seen.heights.at(-1) ? still + 1 : 0;
            seen.heights.push(now);
            seen.at.push(performance.now());
            const came = seen.aside.some((a) => a > 0) && seen.aside.at(-1) === 0;
            if (still > 20 && came) done(seen);
            else requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        }),
    );
  const going = film();
  await page.locator("[data-filmed]").waitFor();
  await sheet.getByRole("button", { name: "参数" }).click();
  const deeper = await going;
  await sheet.getByRole("heading", { name: "参数" }).waitFor();
  // Neither jumps. The sheet takes its time to the new height, where a jump is there in a frame,
  // and the page comes from the side.
  const { heights, at } = deeper;
  const [was, is] = [heights[0]!, heights.at(-1)!];
  const left = at[heights.findLastIndex((h) => h === was)]!;
  const came = at[heights.findIndex((h, i) => i > 0 && h === is)]!;
  // Of one height, there was no way to go.
  const took = was === is ? Infinity : came - left;
  expect(took).toBeGreaterThan(120);
  expect(Math.max(...deeper.aside)).toBeGreaterThan(40);
  expect(deeper.aside.at(-1)).toBe(0);
  expect(await list.count()).toBe(0);

  // Going back in the browser goes up one page, and from the list out of the sheet.
  await page.evaluate(() => history.back());
  await list.waitFor();
  await expect.poll(() => page.url()).toContain("tab=menu");
  // The way back is there every time, not the first alone, and by its button too.
  await sheet.getByRole("button", { name: "参数" }).click();
  await sheet.getByRole("heading", { name: "参数" }).waitFor();
  await sheet.getByRole("button", { name: "返回" }).click();
  await list.waitFor();
  await page.evaluate(() => history.back());
  await sheet.waitFor({ state: "hidden" });
  expect(page.url()).toContain("/strategies/call-buyer");
});
