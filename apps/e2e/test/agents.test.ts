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
    d.agent.call("tell_strategy", { strategy: "idea-desk", action: "idea", message });
  expect(await say({ do: "nothing", why: "价格在区间中部，没有优势" })).toContain('"heard":true');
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

it("taken off and put back", async () => {
  await d.owner.go("/strategies/vol-watch");
  await d.owner.chosen("下线", "确定");
  await d.owner.sees("已下线", 30);
  await d.owner.chosen("重新上线", "确定");
  await d.owner.sees("运行中", 30);
});

it("a strategy that falls is shown as fallen, and said once", async () => {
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
  const fallen = async () =>
    (await d.s.okx()).telegram.filter((t) => t.startsWith("⚠️ <b>期权波动率监控 挂了")).length;
  // Telegram is told one thing at each call of the engine, so this comes about a second later.
  await expect.poll(fallen, { timeout: 10_000 }).toBe(1);
  expect((await d.s.okx()).telegram).toContain("✅ <b>引擎连上了</b>");
  await d.owner.page.waitForTimeout(8000);
  expect(await fallen()).toBe(1);
});
