import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";

const d = drill((d) => d.trading());

it("with the engine gone nothing can be signed, and a command says what will become of it", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  await d.owner.toSign(id);
  await d.owner.sees("签名并发送");
  await d.s.kill("engine");
  await d.owner.status("引擎离线，恢复后才能签名", 60);
  const sign = d.owner.page.getByRole("button", { name: "签名并发送" });
  expect(await sign.isDisabled()).toBe(true);
  await d.owner.go("/strategies/call-buyer");
  await d.owner.menu("暂停开仓");
  await d.owner.status("分钟内恢复就生效");
  await d.owner.press("取消");
  d.s.startEngine();
  await d.owner.go(`/orders/${id}?sign=true`);
  await expect.poll(() => sign.isEnabled(), { timeout: 60_000 }).toBe(true);
  expect((await d.s.okx()).sent).toBe(sent);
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
