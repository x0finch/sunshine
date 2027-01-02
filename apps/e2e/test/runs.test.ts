// A strategy's runs and timetable, as the owner reads them on the phone and at the desk (V1–V7).
import { expect, it } from "vite-plus/test";
import { drill, fast, SILENT } from "../src/drill.ts";
import { DESK, example, type Person } from "../src/people.ts";

const d = drill((d) => d.trading());
/** Its picture once nothing on it moves: a page that slides in, a sheet and its pages. */
const still = async (p: Person, name: string): Promise<void> => {
  await p.page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );
  await d.shot(p, name);
};

it("V3 V4 V6 the runs are a page of their own, the newest first, and one opened shows its steps and what it read", async () => {
  const { page } = d.owner;
  const sheet = page.getByRole("dialog");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("运行中");
  await d.owner.menu("运行记录");
  await page.waitForURL("**/runs/call-buyer");
  const rows = page.locator("main li button");
  await rows.first().waitFor();
  // Its first run is there; the order, the newest first, is held where the pages are read
  // (apps/api/test/kept.test.ts V3).
  const first = await rows.last().textContent();
  expect(first).toContain("启动");
  await still(d.owner, "phone-runs");
  await rows.filter({ hasText: "启动" }).last().click();
  await sheet.getByText("策略启动").waitFor();
  await still(d.owner, "phone-run");
  const read = sheet.getByRole("button", { name: /okx\.readMarket/ }).first();
  await read.click();
  await sheet
    .getByRole("heading", { name: /查了 \d+ 次/ })
    .or(sheet.getByText(/查了 \d+ 次/))
    .first()
    .waitFor();
  await sheet.getByRole("button").filter({ hasText: "okx.readMarket" }).first().click();
  await sheet.getByText("查什么").waitFor();
  await sheet.getByText("回了什么").waitFor();
  await still(d.owner, "phone-run-read");
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
});

it("V1 the timetable opens from the runs, the soonest first, and says why when it does not run", async () => {
  const { page } = d.owner;
  const sheet = page.getByRole("dialog");
  await d.owner.go("/runs/call-buyer");
  await page.locator("main li button").first().waitFor();
  await d.owner.press("更多");
  await sheet.getByText("时间表").waitFor();
  await sheet.getByText("每分钟").waitFor();
  await still(d.owner, "phone-timetable");
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  // V2: with the engine away it says so, and no time.
  await d.s.kill("engine");
  await d.s.later(SILENT);
  await d.owner.go("/runs/call-buyer");
  await page.locator("main li button").first().waitFor();
  await d.owner.press("更多");
  await sheet.getByText("引擎离线，到点不运行", { exact: false }).waitFor({ timeout: 60_000 });
  expect(await sheet.getByText("每分钟").count()).toBe(0);
  await still(d.owner, "phone-timetable-offline");
  await page.keyboard.press("Escape");
  d.s.startEngine();
});

it("V7 each look: the phone and the desk, dark and light, and one that never ran", async () => {
  const desk = await d.another(DESK);
  await desk.go("/runs/call-buyer");
  await desk.page.locator("main li button").first().waitFor();
  await still(desk, "desk-runs");
  await desk.go("/settings");
  await desk.pick("外观", "浅色");
  await desk.go("/runs/call-buyer");
  await desk.page.locator("main li button").first().waitFor();
  await still(desk, "desk-runs-light");
  await d.owner.go("/settings");
  await d.owner.pick("外观", "浅色");
  await d.owner.go("/runs/call-buyer");
  await d.owner.page.locator("main li button").first().waitFor();
  await still(d.owner, "phone-runs-light");
  await d.owner.go("/settings");
  await d.owner.pick("外观", "深色");
  // Handed in and not approved, it has never run.
  await d.agent.submit(example("vol-watch", fast(1)), "监控 BTC 期权波动率");
  await d.owner.go("/runs/vol-watch");
  await d.owner.sees("还没有运行过");
  await still(d.owner, "phone-runs-never");
});
