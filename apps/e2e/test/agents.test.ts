import { expect, it } from "vite-plus/test";
import { drill, fast } from "../src/drill.ts";
import { example } from "../src/people.ts";

const d = drill(async (d) => {
  await d.holding();
  await d.agent.submit(example("vol-watch", fast(2)), "监控 BTC 期权波动率");
  await d.owner.approve("vol-watch@1");
});

it("an agent drives a strategy of its own, and the owner signs what comes of it", async () => {
  await d.agent.submit(example("idea-desk", fast(2)), "由 Agent 驱动，按你设的预算和次数提单");
  await d.owner.approve("idea-desk@1", "手机下单");
  await d.owner.go("/strategies/idea-desk");
  await d.owner.sees("运行中", 30);
  const orders = JSON.parse(await d.agent.call("read_orders")) as {
    shown: { request: { body: string } };
  }[];
  const { instId } = JSON.parse(orders[0]!.shown.request.body) as { instId: string };
  const say = (message: object) =>
    d.agent.call("tellStrategy", { strategy: "idea-desk", action: "idea", message });
  await say({ do: "nothing", why: "价格在区间中部，没有优势" });
  await d.owner.own().getByText("价格在区间中部，没有优势").waitFor();
  await say({ do: "buy", why: "跨周波动率偏低", instrument: instId, size: "1" });
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await d.owner.sees("claude：跨周波动率偏低");
  await d.owner.sign(id);
  await d.owner.status("已成交");
  await d.owner.go("/strategies/idea-desk");
  await d.owner.own().getByRole("cell", { name: instId }).waitFor();
  await d.shot(d.owner, "phone-agent-strategy");
});

it("a strategy is taken off and put back, and those taken off are listed when asked for", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.chosen("下线", "确定");
  await d.owner.sees("已下线", 30);
  await d.owner.go("/");
  await d.owner.sees("运行中策略");
  expect(await d.owner.page.getByRole("link", { name: /期权波动率监控/ }).count()).toBe(0);
  await d.owner.menu("已下线", "过滤策略");
  await d.owner.sees("已下线策略");
  await d.owner.link(/期权波动率监控/);
  // The list has a "更多" of its own, there until the strategy's page has come.
  await d.owner.page.getByRole("heading", { name: "期权波动率监控", level: 1 }).waitFor();
  await d.owner.chosen("重新上线", "确定");
  await d.owner.sees("运行中", 30);
});

// That it is said, and once, is the engine's: apps/engine/test/states.test.ts.
it("a strategy that falls is shown as fallen", async () => {
  const files = example("vol-watch", fast(1));
  files["strategy.ts"] = files["strategy.ts"]!.replace(
    "(state, action, ctx) => {",
    "(state, action, ctx) => {\n  process.exit(3);",
  );
  await d.agent.submit(files, "会挂的版本", "vol-watch@1");
  await d.owner.approve("vol-watch@2");
  await d.owner.go("/");
  await d.owner.sees("重启中", 40);
  await d.shot(d.owner, "phone-fallen");
});
