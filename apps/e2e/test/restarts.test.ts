import { expect, it } from "vite-plus/test";
import { drill, everyFillWasSigned } from "../src/drill.ts";

const d = drill((d) => d.holding());

it("the engine dies with an order out: after the restart it finds the fill and sends nothing", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.done("立即平仓", "确定");
  const id = await d.next();
  const { sent } = await d.s.okx({ mode: "lost_filled", lookups_fail: true });
  await d.owner.sign(id);
  await d.owner.status("只查询，不重发");
  await d.s.kill("engine");
  await d.owner.sees("引擎离线", 60);
  await d.shot(d.owner, "phone-offline");
  await d.s.okx({ mode: "fill", lookups_fail: false });
  d.s.startEngine();
  await d.owner.status("已成交");
  expect((await d.s.okx()).sent).toBe(sent + 1);
});

everyFillWasSigned(d, 2);
