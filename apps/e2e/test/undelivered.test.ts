import { expect, it } from "vite-plus/test";
import { drill, STALE } from "../src/drill.ts";

const d = drill((d) => d.trading());

// That the engine is handed no signature past its deadline, and takes none that old, is held beneath:
// apps/api/test/api.test.ts and apps/engine/test/orders.test.ts.
it("signed as the engine died, it is not offered to be signed again until the engine has spoken", async () => {
  const id = await d.next();
  await d.owner.toSign(id);
  const sign = d.owner.slider();
  await expect.poll(() => sign.isEnabled()).toBe(true);
  await d.s.kill("engine");
  await d.owner.slide();
  // The engine is silent for long, and the signature too old by the time it is back.
  await d.s.later(STALE);
  await d.owner.status("不要再签", 60);
  await d.owner.go(`/orders/${id}`);
  await d.owner.status("已签名，引擎还没有回复");
  expect(await d.owner.page.getByRole("button", { name: "签名下单" }).count()).toBe(0);
  expect(await d.owner.page.getByRole("button", { name: "再签一次" }).count()).toBe(0);
  await d.owner.press("更多");
  await d.owner.page.getByRole("menuitem", { name: "看策略" }).waitFor();
  expect(await d.owner.page.getByRole("menuitem", { name: "拒绝这张单" }).count()).toBe(0);
  await d.shot(d.owner, "phone-signed-unanswered");
  // It never had it, and with the signature too old the order can be signed after all.
  d.s.startEngine();
  await d.owner.page.getByRole("button", { name: "签名下单" }).waitFor({ timeout: 60_000 });
});
