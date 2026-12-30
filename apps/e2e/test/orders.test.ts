import { expect, it } from "vite-plus/test";
import { drill, everyFillWasSigned } from "../src/drill.ts";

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
  await d.owner.chosen("平仓", "确定");
  // The page that is open follows: with the order waiting there is nothing left to close.
  await d.owner.sees("等平仓");
  const id = await d.next();
  await d.owner.go(`/orders/${id}`);
  await d.owner.sees("2 → 0");
  const { sent } = await d.s.okx();
  await d.owner.toSign(id);
  const { page } = d.owner;
  const thumb = d.owner.thumb();
  // It is there once the order is read.
  await d.owner.slider().waitFor();
  const start = (await thumb.boundingBox())!.x;
  await d.owner.slide(0.9);
  await expect.poll(async () => Math.abs((await thumb.boundingBox())!.x - start) < 1).toBe(true);
  expect(await d.owner.slider().isEnabled()).toBe(true);
  expect((await d.s.okx()).sent).toBe(sent);

  // The face was known, yet the passkey gives out nothing to open the key with.
  await page.evaluate(() => {
    const real = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = async (x) => {
      document.documentElement.dataset.asked = "";
      const c = (await real(x)) as PublicKeyCredential;
      Object.defineProperty(c, "getClientExtensionResults", { value: () => ({}) });
      return c;
    };
  });
  // At the end it waits for the finger to leave: before that a browser gives no passkey.
  await d.owner.slide(1, async () => {
    await page.waitForTimeout(500);
    expect(await page.locator("html[data-asked]").count()).toBe(0);
  });
  await page.locator("html[data-asked]").waitFor({ state: "attached" });
  await d.owner.sees("交易密钥打不开，订单没有发送");
  await d.shot(d.owner, "phone-sign-locked");
  expect((await d.s.okx()).sent).toBe(sent);
  await d.owner.finger(true);

  await thumb.tap();
  await d.owner.slider().waitFor({ state: "detached" });
  await d.shot(d.owner, "phone-sign-tapped");
  await page.getByRole("button", { name: "签名并发送" }).tap();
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
  expect(await d.owner.page.getByText("签名并发送").count()).toBe(0);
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
  const sign = d.owner.slider();
  expect(await sign.isDisabled()).toBe(true);
  d.s.tamper = undefined;
  expect((await d.s.okx()).sent).toBe(sent);
});

it("the exchange says no: the reason is shown", async () => {
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.chosen("平仓", "确定");
  await d.s.okx({ mode: "noFill" });
  await d.owner.sign(await d.next());
  await d.owner.status("未成交");
  await d.owner.sees("这个价格没有人成交");
  await d.s.okx({ mode: "fill" });
});

everyFillWasSigned(d, 3);
