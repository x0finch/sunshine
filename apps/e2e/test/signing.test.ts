// The signing sheet: every state it can be in is brought about and looked at.
import { MACHINES } from "@sunshine/shared/machine";
import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";
import { CONSOLE } from "../src/stack.ts";

const d = drill((d) => d.trading());
const seen = new Set<string>();
/** What the browser is told of a request, whatever became of it. */
const say = (state: string, answer = "") => {
  d.s.tamper = (body, path) =>
    path.startsWith("/api/requests")
      ? JSON.stringify({ ...JSON.parse(body), state, answer })
      : body;
};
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

it("the signing sheet goes through every state it has", async () => {
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await button("签名下单").waitFor();
  d.s.consoleDown = true;
  await d.owner.press("签名下单");
  await dialog().getByRole("status").filter({ hasText: "服务" }).waitFor();
  seen.add("loading");
  d.s.consoleDown = false;
  await d.owner.slider().waitFor();
  seen.add("ready");
  // What it cannot read again for a while it holds, and lets go once it can.
  d.s.consoleDown = true;
  await dialog().getByRole("status").filter({ hasText: "服务" }).waitFor();
  seen.add("held");
  d.s.consoleDown = false;
  await dialog().getByRole("status").filter({ hasText: "服务" }).waitFor({ state: "detached" });

  await d.owner.page.evaluate(() => {
    navigator.credentials.get = () =>
      new Promise((_, no) => setTimeout(() => no(new DOMException("", "NotAllowedError")), 1500));
  });
  await d.owner.slide();
  await d.owner.status("等你验证");
  seen.add("signing");
  await d.owner.sees("刷脸没有完成，订单没有发送");
  await d.shot(d.owner, "phone-sign-failed");
  await d.owner.finger(true);

  // Refused by the engine, and no word from it: both lead back to the order as it now is.
  const { sent } = await d.s.okx();
  say("waiting");
  await d.owner.slide();
  await d.owner.status("引擎正在核对");
  seen.add("submitting");
  say("failed", "引擎说不行");
  await d.owner.sees("引擎说不行");
  d.s.tamper = undefined;
  expect((await d.s.okx()).sent).toBeLessThanOrEqual(sent + 1);

  await d.owner.go(`/orders/${id}?sign=true`);
  await d.owner.page.reload();
  await d.owner.sees("这张单已成交，不能再签名");
  seen.add("closed");

  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.chosen("平仓", "确定");
  const close = await d.next();
  await d.owner.toSign(close);
  await d.owner.slider().waitFor();
  say("expired");
  await d.owner.slide();
  await d.owner.sees("引擎没有回复");
  d.s.tamper = undefined;
  // It had arrived, as the order itself says.
  await d.owner.go(`/orders/${close}`);
  await d.owner.status("已成交");

  await d.owner.toSign(await d.next());
  await d.owner.slide();
  await d.owner.status("已提交");
  seen.add("done");
  await d.shot(d.owner, "phone-sign-done");
  await dialog().waitFor({ state: "hidden" });
  await d.owner.page.waitForURL(`${CONSOLE}/orders/**`);
});

it("an order that runs out while it is read can no longer be signed", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.chosen("平仓", "确定");
  await d.owner.toSign(await d.next());
  await d.owner.slider().waitFor();
  await d.owner.page.clock.install();
  await d.owner.page.reload();
  await d.owner.slider().waitFor();
  await d.owner.page.clock.fastForward("31:00");
  await d.owner.sees("快过期了");
  expect(await d.owner.slider().count()).toBe(0);
  await d.owner.page.clock.resume();
});

it("no state was left out", () => {
  expect([...seen].sort()).toEqual(Object.keys(MACHINES.signingPage.states).sort());
});
