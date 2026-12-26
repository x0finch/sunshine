import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";

const d = drill((d) => d.trading());

it("stopped, nothing is sent; stopping needs no passkey and going on does", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  await d.owner.finger(false);
  await d.owner.go("/");
  await d.owner.chosen("紧急停止", "停止");
  await d.owner.sees("已紧急停止");
  await d.owner.finger(true);
  await d.owner.go("/");
  await d.owner.status("紧急停止中");
  await d.owner.sees("暂停中策略");
  await d.owner.go(`/orders/${id}?sign=true`);
  await d.owner.status("解除后才能签名");
  expect(await d.owner.page.getByRole("button", { name: "签名并发送" }).isDisabled()).toBe(true);
  expect((await d.s.okx()).sent).toBe(sent);
  // What says so is the way back.
  await d.owner.go("/orders");
  await d.owner.press("紧急停止中");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "解除" }).click();
  await d.owner.sees("已解除紧急停止");
  // Twice more from one and the same page.
  for (let i = 0; i < 2; i++) {
    await d.owner.press("总览");
    await d.owner.chosen("紧急停止", "停止");
    await d.owner.status("紧急停止中");
    await d.owner.done("紧急停止中", "解除");
    await d.owner.sees("运行中策略");
  }
});

it("stopped while the engine is away, it stands still as soon as it is back", async () => {
  await d.s.kill("engine");
  await d.owner.go("/");
  await d.owner.status("引擎离线", 60);
  await d.owner.menu("紧急停止");
  await d.owner.status("它一恢复就会停住");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "停止" }).click();
  await d.owner.press("不等了");
  await d.owner.go("/");
  await d.owner.status("已按下紧急停止");
  d.s.startEngine();
  await d.owner.status("紧急停止中");
  await d.owner.press("紧急停止中");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "解除" }).click();
  await d.owner.sees("已解除紧急停止");
});
