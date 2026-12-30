import { expect, it } from "vite-plus/test";
import { drill, fast } from "../src/drill.ts";
import { example } from "../src/people.ts";

const d = drill(async (d) => {
  await d.trading();
  await d.agent.submit(example("vol-watch", fast(2)), "监控 BTC 期权波动率");
  await d.owner.approve("vol-watch@1");
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
});

it("the strategy's page shows its figures, and what it may do stands in the menu", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.own().getByText("BTC 平值波动率").waitFor();
  await d.owner.own().getByRole("cell").first().waitFor();
  await d.shot(d.owner, "phone-watch");
  await d.owner.chosen("马上检查", "确定");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.chosen("暂停开仓", "确定");
  await d.owner.sees("暂停中");
  await d.shot(d.owner, "phone-strategy");
  // It is listed with the paused ones, and says so among all.
  await d.owner.go("/");
  await d.owner.sees("运行中策略");
  const row = d.owner.page.getByRole("link", { name: /BTC 看涨期权/ });
  expect(await row.count()).toBe(0);
  await d.owner.menu("暂停中", "过滤策略");
  await d.owner.sees("暂停中策略");
  await row.waitFor();
  await d.owner.menu("全部", "过滤策略");
  await row.getByText("暂停中").waitFor();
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
  // Said only once it is late.
  expect(await d.owner.page.getByText(/更新$/).count()).toBe(0);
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

it("what the reader opened on a strategy's page stays open while its figures move", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.own().getByText("$100,000").waitFor();
  await d.owner.menu("参数");
  await d.owner.picked("超过多少提醒").click();
  const choice = d.owner.page.getByRole("option", { name: "75%" });
  await choice.waitFor();
  await d.s.okx({ spot: 101_000 });
  await d.owner.own().getByText("$101,000").waitFor({ timeout: 30_000 });
  expect(await choice.isVisible()).toBe(true);
  await d.owner.page.keyboard.press("Escape");
  await choice.waitFor({ state: "hidden" });
  await d.owner.page.keyboard.press("Escape");
  await d.owner.page.getByRole("dialog").waitFor({ state: "hidden" });
  await d.s.okx({ spot: 100_000 });
  await d.owner.own().getByText("$100,000").waitFor({ timeout: 30_000 });
});

it("a setting changes with one signature on what it was and what it will be, or not at all", async () => {
  const params = async () =>
    (
      (await d.owner.page.evaluate(async () =>
        (await fetch("/api/strategies/call-buyer?days=30")).json(),
      )) as { strategy: { params: Record<string, unknown> } }
    ).strategy.params;
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  const before = await params();
  const sheet = d.owner.page.getByRole("dialog");
  const shown = d.owner.picked("一次最多花");
  const close = d.owner.own().getByRole("button", { name: "全部平仓" });
  await close.evaluate((e) => e.setAttribute("data-same", ""));

  // What is set stands in the page's menu, not on the page. Chosen, nothing is signed yet: its line
  // says what changes, and beneath there is one button that signs it and one that takes it back.
  await d.owner.menu("参数");
  const confirm = sheet.getByRole("button", { name: "确认", exact: true });
  const reset = sheet.getByRole("button", { name: "重置", exact: true });
  await d.owner.pick("一次最多花", "0.002 BTC");
  await sheet.getByText("0.001 BTC → 0.002 BTC").waitFor();
  await reset.click();
  await confirm.waitFor({ state: "detached" });
  expect(await shown.textContent()).toBe("0.001 BTC");

  // Several at once are signed as one.
  await d.owner.pick("一次最多花", "0.002 BTC");
  await d.owner.pick("止盈", "100%");
  await sheet.getByText("50% → 100%").waitFor();
  await d.shot(d.owner, "phone-settings");
  expect(await params()).toEqual(before);
  // With the wrong finger nothing changes, and what was chosen is still there to be signed.
  await d.owner.finger(false);
  await confirm.click();
  await expect.poll(() => confirm.isEnabled()).toBe(true);
  expect(await params()).toEqual(before);
  await d.owner.finger(true);

  await confirm.click();
  await d.owner.sees("参数已修改");
  // The sheet stays, with what it is now and nothing left to sign.
  await expect.poll(() => shown.textContent()).toBe("0.002 BTC");
  await confirm.waitFor({ state: "detached" });
  await d.owner.away();
  expect(await params()).toEqual({ ...before, budget: 0.002, takeProfit: 100 });
  // New figures go into the page that is there; it is not built again under a finger.
  expect(await close.getAttribute("data-same")).toBe("");
  await d.owner.menu("历史版本");
  await d.owner.sees("一次最多花 改成 0.002 BTC");
});

it("with the wrong finger nothing changes", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.finger(false);
  await d.owner.menu("恢复开仓");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "确定" }).click();
  await d.owner.sees("什么都没改");
  // Back from the question, the list is there again in the same sheet.
  await d.owner.press("返回");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "恢复开仓" }).waitFor();
  await d.owner.arrived();
  await d.owner.away();
  await d.owner.sees("暂停中");
  await d.owner.finger(true);
  await d.owner.chosen("恢复开仓", "确定");
});

it("the log says what the strategy did, and stays through a reload", async () => {
  await d.s.okx({ vol: 0.95 });
  await d.owner.go("/strategies/vol-watch");
  await d.owner.sees("偏高");
  await d.s.okx({ vol: 0.5 });
  await d.owner.menu("日志");
  await d.owner.sees("波动率回落到");
  await d.owner.page.reload();
  await d.owner.sees("波动率回落到");
  await d.shot(d.owner, "phone-logs");
});

it("a page whose engine is gone says how old its figures are", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  expect(await d.owner.page.getByText(/更新$/).count()).toBe(0);
  await d.s.kill("engine");
  // The minute passes on the phone alone.
  await d.owner.page.clock.install();
  await d.owner.page.reload();
  await d.owner.sees("持仓中");
  expect(await d.owner.page.getByText(/更新$/).count()).toBe(0);
  await d.owner.page.clock.fastForward("01:05");
  await d.owner.sees("1 分钟前更新");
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
  expect(lines).toEqual(["平仓", "参数", "暂停开仓", "更换密钥", "历史版本", "日志", "下线"]);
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
