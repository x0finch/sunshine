import { expect, it } from "vite-plus/test";
import { drill, fast } from "../src/drill.ts";
import { DESK, example, type Person } from "../src/people.ts";

const d = drill((d) => d.busy());
const sideways = (p: Person) =>
  p.page.evaluate(() => document.documentElement.scrollWidth > innerWidth);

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
    for (const look of ["dark", "light"]) {
      // The look is kept by the browser: chosen once, every page after it is drawn in it.
      await p.go("/notices");
      await p.page.evaluate((l) => localStorage.setItem("look", l), look);
      for (const path of pages) {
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
    }
  await d.owner.go("/keys?add=true");
  await d.owner.pick("用途", "交易");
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
  // Keys are chosen where a strategy has none yet: on the first version of one that needs them.
  await d.agent.submit(example("sma-strike"), "均线上方卖看涨期权");
  await d.owner.go("/versions/sma-strike@1");
  await d.owner.pick("只读密钥", long);
  await d.owner.picked("只读密钥").filter({ hasText: "很长的名字" }).waitFor();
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
