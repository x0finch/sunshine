import { expect, it } from "vite-plus/test";
import { drill, SILENT } from "../src/drill.ts";

const d = drill((d) => d.trading());

// That stopping takes no passkey, going on does, and a stopped engine sends nothing is held beneath:
// apps/console/test/sign.test.ts, apps/api/test/api.test.ts and apps/engine/test/orders.test.ts.
it("stopped, the console says so and nothing can be signed until it is lifted, as often as it is pressed", async () => {
  const id = await d.next();
  await d.owner.go("/");
  await d.owner.chosen("紧急停止", "停止");
  await d.owner.sees("已紧急停止");
  await d.owner.go("/");
  await d.owner.status("紧急停止中");
  await d.owner.sees("暂停中策略");
  await d.owner.go(`/orders/${id}?sign=true`);
  await d.owner.status("解除后才能签名");
  expect(await d.owner.slider().isDisabled()).toBe(true);
  // What says so is the way back.
  await d.owner.go("/orders");
  await d.owner.press("紧急停止中");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "解除" }).click();
  await d.owner.sees("已解除紧急停止");
  // Twice more from one and the same page.
  for (let i = 0; i < 2; i++) {
    await d.owner.place("总览");
    await d.owner.chosen("紧急停止", "停止");
    await d.owner.status("紧急停止中");
    await d.owner.done("紧急停止中", "解除");
    await d.owner.sees("运行中策略");
  }
});

it("stopped while the engine is away, it stands still as soon as it is back", async () => {
  await d.s.kill("engine");
  await d.s.later(SILENT);
  await d.owner.go("/");
  await d.owner.status("引擎离线", 60);
  await d.shot(d.owner, "phone-offline");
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

it("with the engine gone nothing can be signed, and a command says what will become of it", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  await d.owner.toSign(id);
  await d.owner.sees("签名并发送");
  await d.s.kill("engine");
  await d.s.later(SILENT);
  await d.owner.status("引擎离线，恢复后才能签名", 60);
  const sign = d.owner.slider();
  // The glass takes it a frame after the words say so.
  await expect.poll(() => sign.isDisabled()).toBe(true);
  await d.owner.go("/strategies/call-buyer");
  await d.owner.menu("暂停开仓");
  await d.owner.status("分钟内恢复就生效");
  await d.owner.away();
  d.s.startEngine();
  await d.owner.go(`/orders/${id}?sign=true`);
  await expect.poll(() => sign.isEnabled(), { timeout: 60_000 }).toBe(true);
  expect((await d.s.okx()).sent).toBe(sent);
});
