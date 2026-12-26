import { expect, it } from "vite-plus/test";
import { drill, everyFillWasSigned } from "../src/drill.ts";

const d = drill((d) => d.trading());

it("no answer from the exchange: it looks, does not send again, then asks for a new signature", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx({ mode: "lost_absent" });
  await d.owner.sign(id);
  await d.owner.status("只查询，不重发");
  await d.shot(d.owner, "phone-checking");
  await d.owner.page.getByRole("button", { name: "再签一次" }).waitFor({ timeout: 60_000 });
  expect((await d.s.okx({ mode: "fill" })).sent).toBe(sent + 1);
  await d.owner.sign(id);
  await d.owner.status("已成交");
  expect((await d.s.okx()).sent).toBe(sent + 2);
});

everyFillWasSigned(d, 1);
