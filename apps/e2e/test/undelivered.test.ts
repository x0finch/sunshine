import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";

const d = drill((d) => d.trading());

it("signed as the engine died, it is not offered to be signed again until the engine has spoken", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  await d.owner.toSign(id);
  const sign = d.owner.page.getByRole("button", { name: "签名并发送" });
  await expect.poll(() => sign.isEnabled()).toBe(true);
  await d.s.kill("engine");
  const signed = Date.now();
  await d.owner.slide();
  await d.owner.status("不要再签", 60);
  await d.owner.go(`/orders/${id}`);
  await d.owner.status("已签名，引擎还没有回复");
  expect(await d.owner.page.getByRole("button", { name: "签名下单" }).count()).toBe(0);
  expect(await d.owner.page.getByRole("button", { name: "再签一次" }).count()).toBe(0);
  await d.owner.press("更多");
  await d.owner.page.getByRole("menuitem", { name: "看策略" }).waitFor();
  expect(await d.owner.page.getByRole("menuitem", { name: "拒绝这张单" }).count()).toBe(0);
  await d.shot(d.owner, "phone-signed-unanswered");
  // It never had it, and once the signature is too old the order can be signed after all.
  await expect.poll(() => Date.now() - signed, { timeout: 60_000 }).toBeGreaterThan(30_000);
  d.s.startEngine();
  await d.owner.page.getByRole("button", { name: "签名下单" }).waitFor({ timeout: 60_000 });
  expect((await d.s.okx()).sent).toBe(sent);
});
