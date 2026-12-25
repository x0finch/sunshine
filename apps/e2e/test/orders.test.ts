import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";

const d = drill((d) => d.trading());

it("an order is read, signed on the phone and fills, and is sent once", async () => {
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await d.owner.toSign(id);
  await d.owner.sees("买入 2 张");
  await d.owner.sees(/^BTC 看涨期权，行权价 [\d,]+$/);
  await d.owner.sees(/^\d{4} 年 \d+ 月 \d+ 日到期$/);
  await d.owner.sees("引擎算的，仅供参考");
  await d.shot(d.owner, "phone-sign");
  await d.owner.press("真正签名的内容");
  await d.owner.sees("clOrdId");
  await d.shot(d.owner, "phone-sign-whole");
  await d.owner.slide();
  await d.owner.status("已成交");
  expect((await d.s.okx()).sent).toBe(1);
});

it("closing takes a second signature: a slide that stops short sends nothing, and a tap gives a button", async () => {
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.done("立即平仓", "确定");
  // The page that is open follows: with the order waiting there is nothing left to close.
  await d.owner.page.getByRole("button", { name: "立即平仓" }).waitFor({ state: "detached" });
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await d.owner.sees("2 → 0");
  const { sent } = await d.s.okx();
  await d.owner.toSign(id);
  const { page } = d.owner;
  const sign = page.getByRole("button", { name: "签名并发送" });
  const start = (await sign.boundingBox())!.x;
  await d.owner.slide(0.9);
  await expect.poll(async () => Math.abs((await sign.boundingBox())!.x - start) < 1).toBe(true);
  expect(await sign.isEnabled()).toBe(true);
  expect((await d.s.okx()).sent).toBe(sent);

  // The face was known, yet the passkey gives out nothing to open the key with.
  await page.evaluate(() => {
    const real = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = async (x) => {
      const c = (await real(x)) as PublicKeyCredential;
      Object.defineProperty(c, "getClientExtensionResults", { value: () => ({}) });
      return c;
    };
  });
  await d.owner.slide();
  await d.owner.sees("交易密钥打不开，订单没有发送");
  await d.shot(d.owner, "phone-sign-locked");
  expect((await d.s.okx()).sent).toBe(sent);
  await d.owner.finger(true);

  await sign.tap();
  await page.getByText("滑动签名并发送").waitFor({ state: "detached" });
  await d.shot(d.owner, "phone-sign-tapped");
  await sign.tap();
  await d.owner.status("已成交");
  expect((await d.s.okx()).sent).toBe(2);
});

it("an order rejected on its page is never sent, and needs no passkey", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  await d.owner.go(`/orders/${id}`);
  await d.owner.finger(false);
  await d.owner.chosen("拒绝这张单", "拒绝");
  await d.owner.status("已拒绝");
  await d.owner.finger(true);
  await d.owner.go(`/orders/${id}?sign=true`);
  await d.owner.sees("这张单已拒绝，不能再签名");
  expect(await d.owner.page.getByRole("button", { name: "签名并发送" }).count()).toBe(0);
  expect((await d.s.okx()).sent).toBe(sent);
});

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

it("signed as the engine died, it is not offered to be signed again until the engine has spoken", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  await d.owner.toSign(id);
  const sign = d.owner.page.getByRole("button", { name: "签名并发送" });
  await expect.poll(() => sign.isEnabled()).toBe(true);
  await d.s.kill("engine");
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
  // It never had it, and the signature is too old by now: the order can be signed after all.
  d.s.startEngine();
  await d.owner.page.getByRole("button", { name: "签名下单" }).waitFor({ timeout: 60_000 });
  expect((await d.s.okx()).sent).toBe(sent);
});

it("an order changed on its way to the phone is not sent", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  d.s.tamper = (body) => body.replace(String.raw`\"sz\":\"2\"`, String.raw`\"sz\":\"9\"`);
  await d.owner.toSign(id);
  // It shows what it would sign, not what the engine meant.
  await d.owner.sees("买入 9 张");
  await d.owner.slide();
  await d.owner.sees("和引擎的建议单不一样");
  d.s.tamper = undefined;
  expect((await d.s.okx()).sent).toBe(sent);
});

it("a request with something in it that the phone does not know cannot be signed", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  d.s.tamper = (body) =>
    body.replace(String.raw`\"sz\":\"2\"`, String.raw`\"sz\":\"2\",\"tag\":\"x\"`);
  await d.owner.toSign(id);
  await d.owner.sees("这份请求里有看不懂的内容，不能签名");
  await d.shot(d.owner, "phone-unread");
  const sign = d.owner.page.getByRole("button", { name: "签名并发送" });
  expect(await sign.isDisabled()).toBe(true);
  d.s.tamper = undefined;
  expect((await d.s.okx()).sent).toBe(sent);
});

it("stopped, nothing is sent; stopping needs no passkey and going on does", async () => {
  const id = await d.next();
  const { sent } = await d.s.okx();
  await d.owner.finger(false);
  await d.owner.go("/");
  await d.owner.chosen("紧急停止", "停止");
  await d.owner.sees("已紧急停止");
  await d.owner.finger(true);
  await d.owner.go("/");
  await d.owner.status("紧急停止中");
  await d.owner.sees("暂停中策略");
  await d.owner.go(`/orders/${id}?sign=true`);
  await d.owner.status("解除后才能签名");
  expect(await d.owner.page.getByRole("button", { name: "签名并发送" }).isDisabled()).toBe(true);
  expect((await d.s.okx()).sent).toBe(sent);
  // What says so is the way back.
  await d.owner.go("/orders");
  await d.owner.press("紧急停止中");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "解除" }).click();
  await d.owner.sees("已解除紧急停止");
  // Twice more from one and the same page.
  for (let i = 0; i < 2; i++) {
    await d.owner.press("总览");
    await d.owner.chosen("紧急停止", "停止");
    await d.owner.status("紧急停止中");
    await d.owner.done("紧急停止中", "解除");
    await d.owner.sees("运行中策略");
  }
});

it("stopped while the engine is away, it stands still as soon as it is back", async () => {
  await d.s.kill("engine");
  await d.owner.go("/");
  await d.owner.status("引擎离线", 60);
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

it("the exchange says no: the reason is shown", async () => {
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.done("立即平仓", "确定");
  await d.s.okx({ mode: "no_fill" });
  await d.owner.sign(await d.next());
  await d.owner.status("未成交");
  await d.owner.sees("这个价格没有人成交");
  await d.s.okx({ mode: "fill" });
});

it("every fill has one signature of the owner behind it", async () => {
  const orders = await d.owner.page.evaluate(async () => {
    const list = (await (await fetch("/api/orders")).json()) as { id: string; state: string }[];
    const filled = list.filter((o) => o.state === "filled");
    return Promise.all(
      filled.map(async (o) =>
        (
          (await (await fetch(`/api/orders/${o.id}`)).json()) as { steps: { event: string }[] }
        ).steps.map((t) => t.event),
      ),
    );
  });
  expect(orders.length).toBeGreaterThanOrEqual(4);
  for (const events of orders) {
    const [signed, sent] = ["SIGNED", "FILL_FOUND"].map(
      (e) => events.filter((x) => x === e).length,
    );
    expect(sent).toBe(1);
    // A second signature only after the engine had made sure the first came to nothing.
    expect(signed).toBe(1 + events.filter((x) => x === "NOT_FOUND" || x === "REFUSED").length);
  }
});
