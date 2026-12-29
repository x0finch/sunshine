// The question before a command: every state it can be in is brought about and looked at.
import { MACHINES } from "@sunshine/shared/machine";
import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";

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

it("the question before a command goes through every state it has", async () => {
  const ask = async () => {
    await d.owner.go("/strategies/call-buyer");
    await d.owner.menu("暂停开仓");
    await dialog().waitFor();
  };
  await ask();
  seen.add("asking");
  // Back from it, the list it was chosen from is there again.
  await d.owner.press("返回");
  await dialog().getByRole("button", { name: "暂停开仓" }).waitFor();
  seen.add("canceled");

  await ask();
  await d.owner.page.evaluate(() => {
    navigator.credentials.get = () =>
      new Promise((_, no) => setTimeout(() => no(new DOMException("", "NotAllowedError")), 1500));
  });
  await dialog().getByRole("button", { name: "确定" }).click();
  // The button says how far it is; glass writes a word twice, once to be seen and once to be read out.
  await dialog().getByRole("button", { name: "签名中" }).waitFor();
  seen.add("signing");
  await d.owner.sees("什么都没改");
  await d.owner.finger(true);

  say("waiting");
  await dialog().getByRole("button", { name: "确定" }).click();
  await dialog().getByRole("button", { name: "等引擎收到" }).waitFor();
  seen.add("sending");
  say("expired");
  await d.owner.sees("引擎没有回复。先别再点");
  seen.add("undelivered");
  d.s.tamper = undefined;
  await d.owner.press("知道了");
  await d.owner.away();

  // The engine had it all the same: only the browser was told otherwise.
  await d.owner.chosen("恢复开仓", "确定");
  seen.add("delivered");

  // Left while the answer is on its way: the answer comes all the same, as a message.
  await ask();
  say("waiting");
  await dialog().getByRole("button", { name: "确定" }).click();
  await d.owner.press("不等了");
  await d.owner.away();
  seen.add("left");
  d.s.tamper = undefined;
  await d.owner.sees("已执行“暂停开仓”");
  await d.owner.chosen("恢复开仓", "确定");
});

it("an answer that never came is said, after the question was left, in words that can be read", async () => {
  const page = d.owner.page;
  /** How far the advice stands off its ground, as WCAG counts it: 4.5 is what small text needs.
   * Counted from the picture of it: the toast is glass, and its ground is what is drawn, not a
   * colour its style names. */
  const contrast = async () => {
    const advice = page.locator("[data-slot=toast] [data-slot=toast-description]").first();
    const picture = await advice.screenshot();
    return page.evaluate(
      async (bytes) => {
        const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" });
        const bitmap = await createImageBitmap(blob);
        const pen = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
        pen.drawImage(bitmap, 0, 0);
        const dots = pen.getImageData(0, 0, bitmap.width, bitmap.height).data;
        const lights: number[] = [];
        for (let i = 0; i < dots.length; i += 4) {
          const [r, g, b] = [dots[i]!, dots[i + 1]!, dots[i + 2]!].map((v) => {
            const s = v / 255;
            return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          });
          lights.push(0.2126 * r! + 0.7152 * g! + 0.0722 * b!);
        }
        lights.sort((a, b) => a - b);
        // Most of it is ground; the words are what stands farthest off that, a stray dot aside.
        const share = (of: number) => lights[Math.floor((lights.length - 1) * of)]!;
        const ground = share(0.5);
        const words = ground > share(0.02) + share(0.98) - ground ? share(0.02) : share(0.98);
        return (Math.max(ground, words) + 0.05) / (Math.min(ground, words) + 0.05);
      },
      [...picture],
    );
  };
  for (const look of ["dark", "light"]) {
    await page.evaluate((l) => localStorage.setItem("look", l), look);
    await d.owner.go("/strategies/call-buyer");
    await d.owner.menu("暂停开仓");
    say("waiting");
    await dialog().getByRole("button", { name: "确定" }).click();
    await d.owner.press("不等了");
    await d.owner.away();
    say("expired");
    await d.owner.sees("先别再点，等它恢复后看一下结果");
    // The glass takes a moment to draw, and the words take its tone then.
    await expect.poll(contrast, { timeout: 5000, interval: 100 }).toBeGreaterThan(4.5);
    await d.shot(d.owner, `phone-${look}-no-answer`);
    d.s.tamper = undefined;
    // The engine had it all the same.
    await d.owner.go("/strategies/call-buyer");
    await d.owner.sees("暂停中");
    await d.owner.chosen("恢复开仓", "确定");
  }
  await page.evaluate(() => localStorage.setItem("look", "dark"));
});

it("no state was left out", () => {
  expect([...seen].sort()).toEqual(Object.keys(MACHINES.confirmDialog.states).sort());
});
