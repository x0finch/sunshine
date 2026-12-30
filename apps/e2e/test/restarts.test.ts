import { expect, it } from "vite-plus/test";
import { drill, everyFillWasSigned } from "../src/drill.ts";

const d = drill((d) => d.holding());

it("the owner is led to give the engine his public key, and sees when it knows him", async () => {
  const connect = d.owner.page.getByRole("button", { name: "连接引擎" });
  const test = (says: string) =>
    d.owner.page.getByRole("dialog").getByRole("button", { name: says, exact: true });
  await d.s.kill("engine");
  d.s.startEngine({ OWNER_KEYS: "[]" });
  await d.owner.go("/orders");
  await connect.click();
  await d.owner.knownToEngine(false);
  await expect
    .poll(
      async () => {
        await test("测试连接")
          .or(test("引擎没连上，再试一次"))
          .click({ timeout: 1000 })
          .catch(() => {});
        return test("引擎还没认出你，再试一次").count();
      },
      { timeout: 60_000 },
    )
    .toBe(1);
  expect(await test("进入").count()).toBe(0);
  await d.shot(d.owner, "phone-connect");
  await d.s.kill("engine");
  d.s.startEngine();
  await d.owner.knownToEngine(true);
  await test("引擎还没认出你，再试一次").click();
  await test("引擎已经认出你").waitFor();
  await d.shot(d.owner, "phone-connected");
  await d.owner.go("/people");
  await d.owner.sees("管理员");
  await expect.poll(() => connect.count()).toBe(1);
  await connect.click();
  await d.owner.knownToEngine(true);
});

everyFillWasSigned(d, 1);
