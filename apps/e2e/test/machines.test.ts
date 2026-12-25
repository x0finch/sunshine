// The two machines that live in a page: every state they can be in is brought about and looked at.
import { MACHINES, type MachineName } from "@sunshine/shared/machine";
import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";
import { CONSOLE } from "../src/stack.ts";

const d = drill((d) => d.trading());
const seen = { confirm_dialog: new Set<string>(), signing_page: new Set<string>() };
/** What the browser is told of a request, whatever became of it. */
const say = (state: string, answer = "") => {
  d.s.tamper = (body, path) =>
    path.startsWith("/api/requests")
      ? JSON.stringify({ ...JSON.parse(body), state, answer })
      : body;
};
const dialog = () => d.owner.page.getByRole("dialog");
const button = (name: string) => d.owner.page.getByRole("button", { name, exact: true });

it("the question before a command goes through every state it has", async () => {
  const ask = async () => {
    await d.owner.go("/strategies/call-buyer");
    await d.owner.menu("暂停开仓");
    await dialog().waitFor();
  };
  await ask();
  seen.confirm_dialog.add("asking");
  await d.owner.press("取消");
  await dialog().waitFor({ state: "hidden" });
  seen.confirm_dialog.add("canceled");

  await ask();
  await d.owner.page.evaluate(() => {
    navigator.credentials.get = () =>
      new Promise((_, no) => setTimeout(() => no(new DOMException("", "NotAllowedError")), 1500));
  });
  await dialog().getByRole("button", { name: "确定" }).click();
  await dialog().getByText("签名中").waitFor();
  seen.confirm_dialog.add("signing");
  await d.owner.sees("什么都没改");
  await d.owner.finger(true);

  say("waiting");
  await dialog().getByRole("button", { name: "确定" }).click();
  await dialog().getByText("等引擎收到").waitFor();
  seen.confirm_dialog.add("sending");
  say("expired");
  await d.owner.sees("引擎没有回复。先别再点");
  seen.confirm_dialog.add("undelivered");
  d.s.tamper = undefined;
  await d.owner.press("知道了");
  await dialog().waitFor({ state: "hidden" });

  // The engine had it all the same: only the browser was told otherwise.
  await d.owner.chosen("恢复开仓", "确定");
  seen.confirm_dialog.add("delivered");

  // Left while the answer is on its way: the answer comes all the same, as a message.
  await ask();
  say("waiting");
  await dialog().getByRole("button", { name: "确定" }).click();
  await d.owner.press("不等了");
  await dialog().waitFor({ state: "hidden" });
  seen.confirm_dialog.add("left");
  d.s.tamper = undefined;
  await d.owner.sees("已执行“暂停开仓”");
  await d.owner.chosen("恢复开仓", "确定");
});

it("an answer that never came is said, after the question was left, in words that can be read", async () => {
  const page = d.owner.page;
  /** How far the advice stands off its ground, as WCAG counts it: 4.5 is what small text needs. */
  const contrast = () =>
    page.evaluate(() => {
      const toast = document.querySelector("[data-sonner-toast]")!;
      const pen = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      const light = (...colors: string[]) => {
        for (const c of colors) {
          pen.fillStyle = c;
          pen.fillRect(0, 0, 1, 1);
        }
        const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].map((v) => {
          const s = v / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const ground = getComputedStyle(toast).backgroundColor;
      const words = getComputedStyle(toast.querySelector("[data-description]")!).color;
      const [a, b] = [light(ground), light(ground, words)];
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
  for (const look of ["dark", "light"]) {
    await page.evaluate((l) => localStorage.setItem("look", l), look);
    await d.owner.go("/strategies/call-buyer");
    await d.owner.menu("暂停开仓");
    say("waiting");
    await dialog().getByRole("button", { name: "确定" }).click();
    await d.owner.press("不等了");
    await dialog().waitFor({ state: "hidden" });
    say("expired");
    await d.owner.sees("先别再点，等它恢复后看一下结果");
    expect(await contrast()).toBeGreaterThan(4.5);
    await d.shot(d.owner, `phone-${look}-no-answer`);
    d.s.tamper = undefined;
    // The engine had it all the same.
    await d.owner.go("/strategies/call-buyer");
    await d.owner.sees("暂停中");
    await d.owner.chosen("恢复开仓", "确定");
  }
  await page.evaluate(() => localStorage.setItem("look", "dark"));
});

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
  come();
  const up = await growing;
  const [low, high] = [up[0]!, up.at(-1)!];
  expect(low).toBeLessThan(200);
  expect(high).toBeGreaterThan(400);
  expect(new Set(up.filter((h) => h > low && h < high)).size).toBeGreaterThan(2);
  await button("签名并发送").waitFor();
  await page.unrouteAll({ behavior: "ignoreErrors" });

  // Why it failed comes under the question, and goes when it is asked again.
  await d.owner.go("/strategies/call-buyer");
  await d.owner.finger(false);
  await d.owner.menu("暂停开仓");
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
  seen.signing_page.add("loading");
  d.s.consoleDown = false;
  await button("签名并发送").waitFor();
  seen.signing_page.add("ready");

  await d.owner.page.evaluate(() => {
    navigator.credentials.get = () =>
      new Promise((_, no) => setTimeout(() => no(new DOMException("", "NotAllowedError")), 1500));
  });
  await d.owner.slide();
  await button("等你验证").waitFor();
  seen.signing_page.add("signing");
  await d.owner.sees("刷脸没有完成，订单没有发送");
  await d.shot(d.owner, "phone-sign-failed");
  await d.owner.finger(true);

  // Refused by the engine, and no word from it: both lead back to the order as it now is.
  const { sent } = await d.s.okx();
  say("waiting");
  await d.owner.slide();
  await button("引擎正在核对").waitFor();
  seen.signing_page.add("submitting");
  say("failed", "引擎说不行");
  await d.owner.sees("引擎说不行");
  d.s.tamper = undefined;
  expect((await d.s.okx()).sent).toBeLessThanOrEqual(sent + 1);

  await d.owner.go(`/orders/${id}?sign=true`);
  await d.owner.page.reload();
  await d.owner.sees("这张单已成交，不能再签名");
  seen.signing_page.add("closed");

  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.done("立即平仓", "确定");
  const close = await d.next();
  await d.owner.toSign(close);
  await button("签名并发送").waitFor();
  say("expired");
  await d.owner.slide();
  await d.owner.sees("引擎没有回复");
  d.s.tamper = undefined;
  // It had arrived, as the order itself says.
  await d.owner.go(`/orders/${close}`);
  await d.owner.status("已成交");

  await d.owner.toSign(await d.next());
  await d.owner.slide();
  await button("已提交").waitFor({ timeout: 60_000 });
  seen.signing_page.add("done");
  await d.shot(d.owner, "phone-sign-done");
  await dialog().waitFor({ state: "hidden" });
  await d.owner.page.waitForURL(`${CONSOLE}/orders/**`);
});

it("an order that runs out while it is read can no longer be signed", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.done("立即平仓", "确定");
  await d.owner.toSign(await d.next());
  await button("签名并发送").waitFor();
  await d.owner.page.clock.install();
  await d.owner.page.reload();
  await button("签名并发送").waitFor();
  await d.owner.page.clock.fastForward("31:00");
  await d.owner.sees("快过期了");
  expect(await button("签名并发送").count()).toBe(0);
  await d.owner.page.clock.resume();
});

it("no state was left out", () => {
  for (const [name, states] of Object.entries(seen))
    expect([...states].sort()).toEqual(Object.keys(MACHINES[name as MachineName].states).sort());
});
