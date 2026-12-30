// A strategy's own page that hangs: the console goes on, and does not walk into it again by itself.
import { expect, it } from "vite-plus/test";
import { drill, eager } from "../src/drill.ts";

const d = drill((d) => d.holding());
const PAGE = "page.html";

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

it("a page that hangs is taken down, and opened again only by hand", async () => {
  const files = eager();
  const stuck = `${files[PAGE]}<script>setTimeout(() => { for (;;); }, 1500);</script>`;
  await d.agent.submit({ ...files, [PAGE]: stuck }, "会卡住的页面", "call-buyer@1");
  await d.owner.approve("call-buyer@2");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("这个页面打不开", 30);
  expect(await d.owner.page.locator("iframe").count()).toBe(0);
  // Everything else is there, its button too.
  await d.owner.press("更多");
  await d.owner.page
    .getByRole("dialog")
    .getByRole("button", { name: "平仓", exact: true })
    .waitFor();
  await d.owner.away();
  await d.owner.page.reload();
  await d.owner.sees("这个页面上次卡住了");
  expect(await d.owner.page.locator("iframe").count()).toBe(0);
  await d.shot(d.owner, "phone-hung");
  await d.owner.press("打开");
  await d.owner.own().locator("#sum:visible, #none:visible").waitFor();
});
