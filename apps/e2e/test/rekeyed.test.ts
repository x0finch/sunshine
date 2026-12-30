import type { Locator } from "playwright";
import { expect, it } from "vite-plus/test";
import { drill } from "../src/drill.ts";
import { PHONE } from "../src/people.ts";
import { KEYS_AS_THEY_ARE } from "../src/stack.ts";

const d = drill(async (d) => {
  await d.holding();
  await d.owner.go("/keys");
  await d.owner.ofKey("日常查询", "重命名");
  await d.owner.page.getByLabel("名字").fill("很长的名字".repeat(8));
  await d.owner.press("保存");
  await d.owner.sees(/已改名/);
});

it("a strategy is given other keys, and what it had proposed goes", async () => {
  await d.s.okx({
    known: [
      { key: "trade-key", secret: "trade-secret", passphrase: "trade-pass" },
      { key: "read-key", secret: "read-secret", passphrase: "read-pass" },
      { key: "read-2", secret: "secret-2", passphrase: "pass-2" },
    ],
    keys: { ...KEYS_AS_THEY_ARE, "read-2": KEYS_AS_THEY_ARE["read-key"] },
  });
  await d.owner.addKey("只读", "备用查询", {
    "API Key": "read-2",
    "Secret Key": "secret-2",
    Passphrase: "pass-2",
  });
  const close = async () => {
    await d.owner.go("/strategies/call-buyer");
    await d.owner.sees("持仓中");
    await d.owner.chosen("平仓", "确定");
    return d.next();
  };
  const id = await close();
  await d.owner.go("/strategies/call-buyer");
  await d.owner.menu("更换密钥");
  // Neither the name chosen nor the names to choose from push anything off the screen.
  const whole = async (it: Locator) => {
    const box = (await it.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.viewport!.width);
  };
  const sheet = d.owner.page.getByRole("dialog");
  // The word on the row, not the name the picker beside it carries to be read out.
  const onRow = sheet.locator(":not([data-slot=select-label])");
  await whole(sheet.getByText("只读密钥", { exact: true }).and(onRow));
  const button = d.owner.picked("只读密钥");
  await whole(button);
  const [outer, name] = [await button.boundingBox(), await button.getByText(/很长/).boundingBox()];
  expect(name!.x + name!.width).toBeLessThanOrEqual(outer!.x + outer!.width);
  await button.click();
  // Once it has grown out of its button and stands.
  const list = d.owner.page.getByRole("listbox");
  const right = async () => {
    const box = (await list.boundingBox())!;
    return box.x + box.width;
  };
  await expect.poll(right).toBeLessThanOrEqual(PHONE.viewport!.width);
  await whole(list);
  await d.shot(d.owner, "phone-pick-key");
  // Where nothing under the menu scrolls, the sheet would take the press for a pull of its own.
  const content = "[role=dialog] * { overflow-y: visible !important }";
  await d.owner.page.addStyleTag({ content });
  await d.owner.page.getByRole("option", { name: "备用查询" }).click();
  await d.owner.press("更换");
  await d.owner.sees("已更换密钥");
  await d.owner.go(`/orders/${id}`);
  await d.owner.status("已作废");
  await d.owner.sees("你换了密钥");
  // It goes on with the new one, which also reads what was bought with the one before.
  await d.owner.sign(await close());
  await d.owner.status("已成交");
  await d.owner.go("/keys");
  await d.owner.ofKey("很长的名字", "删除");
  await d.owner.press("删除");
  await d.owner.sees("已删除");
});

it("with its key dead a strategy says so, and closing does not pretend", async () => {
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.chosen("平仓", "确定");
  await d.owner.sees(/已提出 #\d+，还要你签名/);
  await d.owner.press("去看");
  await d.owner.page.waitForURL("**/orders/*");
  await d.owner.chosen("拒绝这张单", "拒绝");
  await d.s.okx({ gone: ["read-2"] });
  await d.owner.go("/strategies/call-buyer");
  await d.owner.menu("平仓");
  await d.owner.page.getByRole("dialog").getByRole("button", { name: "确定" }).click();
  await d.owner.sees("没有做成");
  // Under the sheet, the page says why.
  await d.owner.away();
  await d.owner.status("只读密钥不能用");
  await d.shot(d.owner, "phone-dead-key");
  await d.owner.go("/");
  await d.owner.sees("只读密钥不能用");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.press("更换密钥");
  const change = d.owner.page.getByRole("button", { name: "更换", exact: true });
  expect(await change.isDisabled()).toBe(true);
  // The form opens over this sheet, and what was added is chosen in it.
  await d.owner.press("添加密钥");
  await d.owner.typeKey("只读", "新的查询");
  await d.shot(d.owner, "phone-add-key-over");
  await d.owner.press("加密保存");
  await d.owner.sees(/^新的查询$/);
  await change.click();
  await d.owner.sees("已更换密钥");
});
