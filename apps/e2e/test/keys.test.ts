import { expect, it } from "vite-plus/test";
import { drill, eager } from "../src/drill.ts";
import { PHONE } from "../src/people.ts";
import { KEYS_AS_THEY_ARE } from "../src/stack.ts";

const d = drill();
const KEYS_THAT_WITHDRAW = {
  ...KEYS_AS_THEY_ARE,
  "trade-key": { ...KEYS_AS_THEY_ARE["trade-key"], perm: "read_only,trade,withdraw" },
};

it("a trading strategy needs its keys, which are added without leaving its page", async () => {
  await d.agent.submit(eager(), "波动率低时买看涨期权");
  await d.owner.go("/versions/call-buyer@1");
  // Both are named from the start, and whose the second one is.
  await d.owner.sees("交易密钥");
  await d.owner.sees("引擎查询用");
  const add = d.owner.page.getByRole("button", { name: "添加密钥" });
  await add.nth(1).click();
  await d.owner.sees("只读，引擎查询用");
  await d.shot(d.owner, "phone-add-key-in-place");
  await d.owner.typeKey("只读", "日常查询");
  await d.owner.press("加密保存");
  await d.owner.sees("只读密钥“日常查询” 已添加", 60);
  // OKX gives an account no name. Put off, it goes by the end of its number and is asked again.
  await d.owner.sees("这个账户叫什么");
  const called = d.owner.page.getByLabel("账户名字");
  expect(await called.getAttribute("placeholder")).toBe("账户@5518");
  await d.shot(d.owner, "phone-name-account");
  await d.owner.press("先不起名");
  await d.owner.sees("OKX 账户@5518");
  await d.owner.sees(/^日常查询$/);
  const no = d.owner.page.getByRole("button", { name: "还缺交易密钥" });
  await no.waitFor();
  expect(await no.isDisabled()).toBe(true);
  await d.shot(d.owner, "phone-choose-key");
  await add.click();
  await d.owner.sees("交易，你下单时签名用");
  await d.owner.typeKey("交易", "手机下单");
  await d.owner.press("加密保存");
  await d.owner.sees("这个账户叫什么", 60);
  await called.fill("期权子账户");
  await d.owner.press("保存");
  await d.owner.sees("账户“期权子账户” 已起名");
  // Both are chosen, and it is still the same page.
  await d.owner.sees("OKX 期权子账户");
  await d.owner.sees(/^手机下单$/);
  await d.owner.sees(/^日常查询$/);
  expect(new URL(d.owner.page.url()).pathname).toMatch(/^\/versions\//);
  await d.owner.done("批准并切换", "批准");
});

it("a key that may do too much, is mistyped or is here already does not come in", async () => {
  await d.s.okx({ keys: KEYS_THAT_WITHDRAW });
  await d.owner.fillKey("交易", "提币的");
  await d.owner.press("加密保存");
  await d.owner.sees("可以提币");
  await d.s.okx({ keys: KEYS_AS_THEY_ARE });
  await d.owner.fillKey("只读", "手抖", { Passphrase: "wrong" });
  await d.owner.press("加密保存");
  // The part to blame says so itself, until it is changed.
  const passphrase = d.owner.page.getByLabel("Passphrase");
  await d.owner.sees("Passphrase 不对");
  expect(await passphrase.getAttribute("aria-invalid")).toBe("true");
  await d.shot(d.owner, "phone-key-wrong");
  await passphrase.fill("another");
  expect(await passphrase.getAttribute("aria-invalid")).toBe("false");
  await d.owner.fillKey("只读", "手抖", { "API Key": "nobody" });
  await d.owner.press("加密保存");
  await d.owner.sees("OKX 找不到这把密钥");
  expect(await d.owner.page.getByLabel("API Key").getAttribute("aria-invalid")).toBe("true");
  await d.owner.fillKey("只读", "手抖", { Passphrase: "中文" });
  await d.owner.press("加密保存");
  await d.owner.sees("里面有中文");
  await d.owner.fillKey("只读", "又一把");
  await d.owner.press("加密保存");
  await d.owner.sees("这把已经加过了");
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
  // What it keeps is the look and what was read, and nothing of a key.
  expect(stored.filter((name) => name !== "look" && name !== "seen")).toEqual([]);
  const kept = await d.owner.page.evaluate(() => Object.values(localStorage).join());
  expect(kept).not.toMatch(/trade-(key|secret|pass)/);
  await d.owner.slide();
  await d.owner.status("已成交");
});

it("a trade key is used once with the passkey, so the exchange does not stop it", async () => {
  await d.owner.go("/keys");
  await d.owner.press(/^手机下单/);
  await d.owner.sees("可用");
  const id = await d.owner.page.evaluate(async () => {
    const { keys } = (await (await fetch("/api/keys")).json()) as {
      keys: { id: string; name: string }[];
    };
    return keys.find((k) => k.name === "手机下单")!.id;
  });
  // As the message in Telegram leads there.
  await d.owner.go(`/keys?use=${id}`);
  await d.owner.sees("不下单");
  await d.shot(d.owner, "phone-use-key");
  await d.owner.press("用一次");
  await d.owner.sees("可以继续用了");
});

it("a key is renamed, and one in use cannot be removed", async () => {
  await d.owner.go("/keys");
  await d.owner.ofKey("日常查询", "重命名");
  await d.owner.page.getByLabel("名字").fill("引擎查询");
  await d.owner.press("保存");
  await d.owner.sees("引擎查询");
  await d.owner.ofKey("引擎查询", "删除");
  await d.owner.press("删除");
  await d.owner.sees("还在用它");
  await d.owner.menu("全部删除", /^管理 OKX/);
  await d.owner.press("全部删除");
  await d.owner.sees("还在用它");
});

it("a name as long as allowed leaves the page whole", async () => {
  const long = "很长的名字".repeat(8);
  await d.owner.go("/keys");
  await d.owner.ofKey("引擎查询", "重命名");
  await d.owner.page.getByLabel("名字").fill("");
  await d.owner.press("保存");
  await d.owner.sees("先写名字");
  // The message that says so has the word in its name too.
  await d.owner.page.getByLabel("名字", { exact: true }).fill(long);
  await d.owner.press("保存");
  const row = d.owner.page.getByRole("button", { name: new RegExp(`^${long}`) });
  await row.waitFor();
  const box = (await row.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.viewport!.width);
});
