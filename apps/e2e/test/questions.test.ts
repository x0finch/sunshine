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
  /** How far the advice stands off its ground, as WCAG counts it: 4.5 is what small text needs. */
  const contrast = () =>
    page.evaluate(() => {
      const toast = document.querySelector("[data-slot=toast]")!;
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
      const words = getComputedStyle(toast.querySelector("[data-slot=toast-description]")!).color;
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
    await d.owner.away();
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

it("no state was left out", () => {
  expect([...seen].sort()).toEqual(Object.keys(MACHINES.confirmDialog.states).sort());
});
