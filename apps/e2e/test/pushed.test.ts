import { expect, it } from "vite-plus/test";
import { SoftPhone } from "../../../packages/shared/test/phone.ts";
import { drill } from "../src/drill.ts";
import { CONSOLE } from "../src/stack.ts";

const d = drill((d) => d.trading());
const phone = new SoftPhone();
/** Presses the switch, which stood the other way. */
const push = async (on: boolean) => {
  const it = d.owner.page.getByRole("switch", { name: "推送到这台设备", checked: !on });
  await it.click();
};

it("a browser that takes no push says what does", async () => {
  const { page } = d.owner;
  await page.addInitScript(() => Reflect.deleteProperty(window, "pushManager"));
  await d.owner.go("/settings");
  await d.owner.sees("现在只发 Telegram");
  await push(true);
  await d.owner.sees("iPhone 要从主屏幕打开 Sunshine");
  await d.owner.sees("现在只发 Telegram");
});

it("an order to sign is pushed to the phone, and pressing it leads to the signature", async () => {
  const { page } = d.owner;
  // As Safari has it: Chromium gives a page no `pushManager` of its own.
  await page.addInitScript(
    ({ endpoint, keys }) => {
      const made = {
        endpoint,
        toJSON: () => ({ endpoint, keys }),
        unsubscribe: async () => (localStorage.removeItem("subscribed"), true),
      };
      Notification.requestPermission = async () => "granted";
      const pushManager = {
        getSubscription: async () => (localStorage.getItem("subscribed") ? made : null),
        subscribe: async (how: { applicationServerKey: Uint8Array }) => {
          const key = btoa(String.fromCharCode(...how.applicationServerKey));
          localStorage.setItem("subscribed", key);
          return made;
        },
      };
      Object.assign(window, { pushManager });
    },
    { endpoint: phone.endpoint, keys: phone.keys },
  );
  await d.owner.go("/settings");
  await push(true);
  await d.owner.sees("推送已打开");
  await d.owner.sees("和 Telegram 一起发");
  await d.shot(d.owner, "phone-push");
  await page.reload();
  await d.owner.sees("和 Telegram 一起发");
  const key = Buffer.from(
    (await page.evaluate(() => localStorage.getItem("subscribed")))!,
    "base64",
  ).toString("base64url");
  const pushed = async () =>
    (await d.s.okx()).pushed.map((p) => phone.read(p, key, CONSOLE).notification);

  // The next order comes once this one is decided.
  const before = await d.next();
  await d.owner.go(`/orders/${before}`);
  await d.owner.chosen("拒绝这张单", "拒绝");
  // The message of the one before may still have been on its way when push was turned on.
  const sign = async () =>
    (await pushed()).find(
      (n) => n.title.endsWith("开仓待签名") && !n.navigate.includes(`/orders/${before}?`),
    );
  await expect.poll(sign, { timeout: 30_000 }).toBeTruthy();
  const one = (await sign())!;
  expect(one).toMatchObject({ title: "BTC 看涨期权 开仓待签名", silent: false });
  expect(one.body).toContain("平台没有核对");
  expect(one.navigate).toMatch(new RegExp(`^${CONSOLE}/orders/\\d+\\?sign=true$`));
  await page.goto(one.navigate);
  await page.getByRole("button", { name: "签名并发送" }).waitFor();
});

it("turned off, or signed out, the phone gets nothing more", async () => {
  const listed = () =>
    d.owner.page.evaluate(async () => (await fetch("/api/phones")).json() as Promise<string[]>);
  await d.owner.go("/settings");
  await push(false);
  await d.owner.sees("推送已关闭");
  await d.owner.sees("现在只发 Telegram");
  expect(await listed()).toEqual([]);
  await push(true);
  await d.owner.sees("和 Telegram 一起发");
  expect(await listed()).toHaveLength(1);
  await d.owner.menu("退出登录");
  await d.owner.page.waitForURL("**/login**");
  await d.owner.press("用通行密钥登录");
  await d.owner.page.waitForURL(`${CONSOLE}/**`);
  await expect.poll(listed).toEqual([]);
});
