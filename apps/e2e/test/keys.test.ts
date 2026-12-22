import { expect, it } from "vite-plus/test";
import { drill, eager } from "../src/drill.ts";
import { PHONE } from "../src/people.ts";

const d = drill((d) => d.ready());
const KEYS_AS_THEY_ARE = {
  "trade-key": { perm: "read_only,trade", ip: "10.0.0.1", label: "phone" },
  "read-key": { perm: "read_only", ip: "", label: "engine" },
};
const KEYS_THAT_WITHDRAW = {
  ...KEYS_AS_THEY_ARE,
  "trade-key": { ...KEYS_AS_THEY_ARE["trade-key"], perm: "read_only,trade,withdraw" },
};

it("a trading strategy needs a key chosen before it is approved", async () => {
  await d.agent.submit(eager(), "波动率低时买看涨期权");
  await d.owner.go("/versions/call-buyer@1");
  const no = d.owner.page.getByRole("button", { name: "先选密钥" });
  await no.waitFor();
  expect(await no.isDisabled()).toBe(true);
  await d.shot(d.owner, "phone-choose-key");
  await d.owner.approve("call-buyer@1", "手机下单");
});

it("a key that may do too much, is mistyped or is here already does not come in", async () => {
  await d.s.okx({ keys: KEYS_THAT_WITHDRAW });
  await d.owner.fillKey("交易", "提币的");
  await d.owner.press("加密保存");
  await d.owner.sees("可以提币");
  await d.s.okx({ keys: KEYS_AS_THEY_ARE });
  await d.owner.fillKey("只读", "手抖", { Passphrase: "wrong" });
  await d.owner.press("加密保存");
  await d.owner.sees("口令不对");
  await d.owner.fillKey("只读", "手抖", { Passphrase: "中文" });
  await d.owner.press("加密保存");
  await d.owner.sees("只能是英文字母");
  await d.owner.fillKey("只读", "又一把");
  await d.owner.press("加密保存");
  await d.owner.sees("已经有这把了");
  await d.owner.go("/keys");
  await d.owner.sees("手机下单");
  for (const name of ["提币的", "手抖", "又一把"])
    expect(await d.owner.page.getByText(name).count()).toBe(0);
});

it("a phone that has nothing but the passkey opens the trade key", async () => {
  const id = await d.next();
  await d.owner.toSign(id);
  const stored = await d.owner.page.evaluate(async () => [
    ...Object.keys(localStorage),
    ...(await indexedDB.databases()).map((d) => d.name),
  ]);
  expect(stored).toEqual(["look"]);
  await d.owner.press("签名并发送");
  await d.owner.status("已成交");
});

it("a key is renamed, and one in use cannot be removed", async () => {
  await d.owner.go("/keys");
  await d.owner.press("管理 日常查询");
  await d.owner.page.getByRole("menuitem", { name: "重命名" }).click();
  await d.owner.page.getByLabel("名字").fill("引擎查询");
  await d.owner.press("下一步");
  await d.owner.press("确定");
  await d.owner.sees("引擎查询");
  await d.owner.press("管理 引擎查询");
  await d.owner.page.getByRole("menuitem", { name: "移除" }).click();
  await d.owner.press("移除");
  await d.owner.sees("还在用它");
});

it("a name as long as allowed leaves the page whole", async () => {
  const long = "很长的名字".repeat(8);
  await d.owner.go("/keys");
  await d.owner.press("管理 引擎查询");
  await d.owner.page.getByRole("menuitem", { name: "重命名" }).click();
  await d.owner.page.getByLabel("名字").fill("");
  await d.owner.press("下一步");
  await d.owner.sees("先写名字");
  await d.owner.page.getByLabel("名字").fill(long);
  await d.owner.press("下一步");
  await d.owner.press("确定");
  const menu = d.owner.page.getByRole("button", { name: `管理 ${long}` });
  await menu.waitFor();
  const box = (await menu.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.viewport!.width);
});

it("a strategy is given other keys, and what it had proposed goes", async () => {
  await d.s.okx({
    known: [
      ["trade-key", "trade-secret", "trade-pass"],
      ["read-key", "read-secret", "read-pass"],
      ["read-2", "secret-2", "pass-2"],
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
    await d.owner.done("立即平仓", "确定");
    return d.next();
  };
  const id = await close();
  await d.owner.go("/strategies/call-buyer");
  await d.owner.press("管理");
  await d.owner.page.getByRole("menuitem", { name: "更换密钥" }).click();
  await d.owner.page.getByRole("combobox", { name: "只读密钥" }).click();
  await d.owner.page.getByRole("option", { name: "备用查询" }).click();
  await d.owner.press("下一步");
  await d.owner.press("确定");
  await d.owner.sees("已更换密钥");
  await d.owner.go(`/orders/${id}`);
  await d.owner.status("这张单已作废");
  await d.owner.sees("你换了密钥");
  // It goes on with the new one, which also reads what was bought with the one before.
  await d.owner.sign(await close());
  await d.owner.status("已成交");
  await d.owner.go("/keys");
  await d.owner.press(/^管理 很长的名字/);
  await d.owner.page.getByRole("menuitem", { name: "移除" }).click();
  await d.owner.press("移除");
  await d.owner.sees("已移除");
});

it("with its key dead a strategy says so, and closing does not pretend", async () => {
  await d.owner.sign(await d.next());
  await d.owner.status("已成交");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.sees("持仓中");
  await d.owner.done("立即平仓", "确定");
  await d.owner.sees(/已提出 #\d+，还要你签名/);
  await d.owner.press("去看");
  await d.owner.page.waitForURL("**/orders/*");
  await d.owner.done("拒绝", "拒绝");
  await d.s.okx({ gone: ["read-2"] });
  await d.owner.go("/strategies/call-buyer");
  await d.owner.confirm("立即平仓", "确定");
  await d.owner.sees("没有做成");
  await d.owner.status("只读密钥不能用");
  await d.shot(d.owner, "phone-dead-key");
  await d.owner.go("/");
  await d.owner.sees("密钥不能用");
  await d.owner.go("/strategies/call-buyer");
  await d.owner.press("更换密钥");
  expect(await d.owner.page.getByRole("button", { name: "下一步" }).isDisabled()).toBe(true);
  await d.owner.press("取消");
});
