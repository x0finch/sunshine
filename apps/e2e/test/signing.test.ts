// The signing sheet: every state it can be in is brought about and looked at.
import { MACHINES } from "@sunshine/shared/machine";
import type { OrderPage } from "@sunshine/shared/views";
import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";
import { CONSOLE } from "../src/stack.ts";

const d = drill((d) => d.trading());
const seen = new Set<string>();
/** What the browser is told became of what it asks the engine; and of an order's page, if `read`. */
const say = (state: string, answer = "", read?: (page: OrderPage) => OrderPage) => {
  d.s.tamper = (body, path) => {
    if (path.startsWith("/api/requests"))
      return JSON.stringify({ ...JSON.parse(body), state, answer });
    const isPage = read !== undefined && /^\/api\/orders\/[^/?]+$/.test(path);
    return isPage ? JSON.stringify(read(JSON.parse(body) as OrderPage)) : body;
  };
};
const dialog = () => d.owner.page.getByRole("dialog");
const button = (name: string) => d.owner.page.getByRole("button", { name, exact: true });

it("the signing sheet goes through every state it has", async () => {
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await button("签名下单").waitFor();
  d.s.consoleDown = true;
  await d.owner.press("签名下单");
  await dialog().getByRole("status").filter({ hasText: "服务" }).waitFor();
  seen.add("loading");
  d.s.consoleDown = false;
  await d.owner.slider().waitFor();
  seen.add("ready");
  // What it cannot read again for a while it holds, and lets go once it can.
  d.s.consoleDown = true;
  await dialog().getByRole("status").filter({ hasText: "服务" }).waitFor();
  seen.add("held");
  d.s.consoleDown = false;
  await dialog().getByRole("status").filter({ hasText: "服务" }).waitFor({ state: "detached" });

  await d.owner.page.evaluate(() => {
    navigator.credentials.get = () =>
      new Promise((_, no) => setTimeout(() => no(new DOMException("", "NotAllowedError")), 1500));
  });
  await d.owner.slide();
  await d.owner.status("等你验证");
  seen.add("signing");
  await d.owner.sees("刷脸没有完成，订单没有发送");
  await d.shot(d.owner, "phone-sign-failed");
  await d.owner.finger(true);

  // Refused by the engine, and no word from it: both lead back to the order as it now is.
  say("waiting");
  await d.owner.slide();
  await d.owner.status("引擎正在核对");
  seen.add("submitting");
  say("failed", "引擎说不行");
  await d.owner.sees("引擎说不行");
  d.s.tamper = undefined;

  await d.owner.go(`/orders/${id}?sign=true`);
  await d.owner.page.reload();
  await d.owner.sees("这张单已成交，不能再签名");
  seen.add("closed");

  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.chosen("平仓", "确定");
  const close = await d.next();
  await d.owner.toSign(close);
  await d.owner.slider().waitFor();
  // No word of it at all: its request runs out, and the order reads as it stood. The engine, told at
  // once, may have the order on its way before the page reads it again, and that would be word of it.
  say("expired", "", (page) => ({ ...page, order: { ...page.order, state: "waiting" } }));
  await d.owner.slide();
  await d.owner.sees("引擎没有回复");
  d.s.tamper = undefined;
  // It had arrived, as the order itself says.
  await d.owner.go(`/orders/${close}`);
  await d.owner.status("已成交");

  await d.owner.toSign(await d.next());
  await d.owner.slide();
  await d.owner.status("已提交");
  seen.add("done");
  await d.shot(d.owner, "phone-sign-done");
  await dialog().waitFor({ state: "hidden" });
  await d.owner.page.waitForURL(`${CONSOLE}/orders/**`);
});

it("an order that runs out while it is read can no longer be signed", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.chosen("平仓", "确定");
  await d.owner.toSign(await d.next());
  await d.owner.slider().waitFor();
  await d.owner.page.clock.install();
  await d.owner.page.reload();
  await d.owner.slider().waitFor();
  await d.owner.page.clock.fastForward("31:00");
  await d.owner.sees("快过期了");
  expect(await d.owner.slider().count()).toBe(0);
  await d.owner.page.clock.resume();
});

it("no state was left out", () => {
  expect([...seen].sort()).toEqual(Object.keys(MACHINES.signingPage.states).sort());
});
