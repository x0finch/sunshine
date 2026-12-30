// With an order waiting for a signature: what the sheet does before anything is signed, and what the
// console says when its server is away. Nothing here is asked of the engine.
import { expect, it } from "vite-plus/test";
import { pages } from "../src/drill.ts";

const d = pages("trading");
const dialog = () => d.owner.page.getByRole("dialog");
const button = (name: string) => d.owner.page.getByRole("button", { name, exact: true });

it("a sheet grows to what comes into it, and shrinks to what is left, without a jump", async () => {
  const page = d.owner.page;
  const id = await d.next();
  let come!: () => void;
  const held = new Promise<void>((done) => (come = done));
  await d.owner.go(`/orders/${id}`);
  await button("签名下单").waitFor();
  // The sheet's own reading of the order ends when the drill lets it.
  await page.route(`**/api/orders/${id}`, async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  await d.owner.press("签名下单");
  await dialog().getByRole("heading", { name: "正在读取" }).waitFor();
  await page.waitForTimeout(800);
  /** The height at every frame from here until it has stood still. */
  const film = () =>
    dialog().evaluate(
      (e) =>
        new Promise<number[]>((done) => {
          const seen = [(e as HTMLElement).offsetHeight];
          (e as HTMLElement).dataset.filmed = "";
          let still = 0;
          const look = () => {
            const now = (e as HTMLElement).offsetHeight;
            still = now === seen.at(-1) ? still + 1 : 0;
            seen.push(now);
            if (still > 20 && seen[0] !== now) done(seen);
            else requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        }),
    );
  const growing = film();
  // A busy page may be slow to begin; what comes before that is not on the film.
  await page.locator("[data-filmed]").waitFor();
  come();
  const up = await growing;
  const [low, high] = [up[0]!, up.at(-1)!];
  expect(low).toBeLessThan(200);
  expect(high).toBeGreaterThan(400);
  expect(new Set(up.filter((h) => h > low && h < high)).size).toBeGreaterThan(2);
  await d.owner.slider().waitFor();
  await page.unrouteAll({ behavior: "ignoreErrors" });

  // Why it failed comes under the question, and goes when it is asked again.
  await d.owner.go("/strategies/call-buyer");
  await d.owner.finger(false);
  // What the strategy's own page asks for is asked in the platform's question, over the page.
  await d.owner.own().getByRole("button", { name: "全部平仓" }).click();
  await dialog().getByRole("button", { name: "确定" }).click();
  await d.owner.sees("什么都没改");
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    navigator.credentials.get = () =>
      new Promise((_, no) => setTimeout(() => no(new DOMException("", "NotAllowedError")), 3000));
  });
  const shrinking = film();
  await dialog().getByRole("button", { name: "确定" }).click();
  const down = await shrinking;
  const [tall, short] = [down[0]!, down.at(-1)!];
  expect(short).toBeLessThan(tall);
  expect(new Set(down.filter((h) => h < tall && h > short)).size).toBeGreaterThan(2);
  await d.owner.sees("什么都没改");
  await d.owner.finger(true);
  await d.owner.press("取消");
});

it("a request with something in it that the phone does not know cannot be signed", async () => {
  const id = await d.next();
  d.s.tamper = (body) =>
    body.replace(String.raw`\"sz\":\"2\"`, String.raw`\"sz\":\"2\",\"tag\":\"x\"`);
  await d.owner.toSign(id);
  await d.owner.sees("这份请求里有看不懂的内容，不能签名");
  await d.shot(d.owner, "phone-unread");
  const sign = d.owner.slider();
  // The phone cannot sign it, which is all a page can show. That the engine reads no such request
  // either is held where the engine is (apps/engine/test/request.test.ts).
  expect(await sign.isDisabled()).toBe(true);
  d.s.tamper = undefined;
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
