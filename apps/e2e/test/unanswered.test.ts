import { it } from "vite-plus/test";
import { drill, everyFillWasSigned, STALE } from "../src/drill.ts";

const d = drill((d) => d.trading());

// That it is looked up and never sent again is held in apps/engine/test/orders.test.ts.
it("no answer from the exchange: the order says it is looked up, then is signed a second time", async () => {
  const id = await d.next();
  await d.s.okx({ mode: "lostAbsent" });
  await d.owner.sign(id);
  await d.owner.status("只查询，不重发");
  await d.shot(d.owner, "phone-checking");
  await d.s.later(STALE);
  await d.owner.page.getByRole("button", { name: "再签一次" }).waitFor({ timeout: 60_000 });
  await d.s.okx({ mode: "fill" });
  await d.owner.sign(id);
  await d.owner.status("已成交");
});

everyFillWasSigned(d, 1);
