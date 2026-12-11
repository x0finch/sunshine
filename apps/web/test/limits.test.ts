// What the parameters page builds for a change to a tunable limit (#72): the shared contract's
// vectors, built the same way in this browser, and how a typed value is read.
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vite-plus/test";
import { limitChangeProblems } from "@sunshine/signer/contracts";
import { buildLimitChange, compareDecimal, lowers, shown, TUNABLE, typedValue } from "@/lib/limits";

const CONTRACTS = new URL("../../../contracts/", import.meta.url);
const vector = (name: string) =>
  JSON.parse(readFileSync(new URL(`vectors/${name}`, CONTRACTS), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
for (const name of readdirSync(new URL("schemas/", CONTRACTS)))
  ajv.addSchema(JSON.parse(readFileSync(new URL(`schemas/${name}`, CONTRACTS), "utf8")));
const at = (expires: string) => new Date(Date.parse(expires) - 10 * 60_000);

describe("a limit change", () => {
  const CHANGES: { name: string; limit_change: any }[] = vector("limit_change.json").valid;

  test("is each vector's, byte for byte", async () => {
    for (const { limit_change: change } of CHANGES) {
      const b = change.body;
      const built = await buildLimitChange(b.strategy, b.manifest, b.limit, b.value, {
        nonce: b.nonce,
        now: at(b.expires_at),
      });
      expect(built).toEqual(change);
      expect(ajv.validate("https://sunshine.local/contracts/limit_change.schema.json", built)).toBe(
        true,
      );
      expect(limitChangeProblems(built)).toEqual([]);
    }
  });

  test("names the same limits the contract does", () => {
    const schema = JSON.parse(
      readFileSync(new URL("schemas/limit_change.schema.json", CONTRACTS), "utf8"),
    );
    expect([...TUNABLE]).toEqual(schema.properties.body.properties.limit.enum);
  });
});

describe("a typed value", () => {
  test.each([
    ["max_size", "3", "5", { value: "3" }],
    ["max_size", " 2.50 ", "5", { value: "2.5" }],
    ["max_size", "0", "5", { value: "0" }],
    ["max_size", ".5", "5", { value: "0.5" }],
    ["max_size", "5", "5", { value: "5" }],
    ["max_size", "5.1", "5", { problem: "不能高于版本上限 5 张" }],
    ["max_size", "-1", "5", { problem: "请输入不小于 0 的数" }],
    ["max_size", "1e1", "50", { problem: "请输入不小于 0 的数" }],
    ["max_size", "", "5", { problem: "请输入不小于 0 的数" }],
    ["max_size", "abc", "5", { problem: "请输入不小于 0 的数" }],
    ["price_band", "2", "0.05", { value: "0.02" }],
    ["price_band", "0.5", "0.05", { value: "0.005" }],
    ["price_band", "6", "0.05", { problem: "不能高于版本上限 5%" }],
    ["max_orders_per_day", "3", "5", { value: "3" }],
    ["max_orders_per_day", "2.5", "5", { problem: "请输入整数" }],
    ["max_notional", `0.${"1".repeat(40)}`, "2", { problem: "数字太长" }],
  ] as const)("%s %j under a cap of %s is %j", (limit, text, cap, read) => {
    expect(typedValue(limit, text, cap)).toEqual(read);
  });
});

describe("a value as the page shows it", () => {
  test.each([
    ["max_size", "2.5", "2.5 张"],
    ["max_open_contracts", "20", "20 张"],
    ["price_band", "0.05", "5%"],
    ["price_band", "0.005", "0.5%"],
    ["price_band", "0", "0%"],
    ["max_orders_per_day", "5", "5 单"],
    ["max_notional", "0.25", "0.25"],
  ] as const)("%s %s is %s", (limit, value, text) => {
    expect(shown(limit, value)).toBe(text);
  });
});

describe("whether a change lowers", () => {
  test.each([
    ["3", "4", true],
    ["4", "4", false],
    ["5", "4", false],
    ["0.04", "0.05", true],
    ["10", "9.5", false],
  ])("%s against %s in force: %s", (value, inForce, lower) => {
    expect(lowers(value, inForce)).toBe(lower);
  });

  test("is not known before the signer reports a value in force: it is signed", () => {
    expect(lowers("0", null)).toBe(false);
  });

  test("compares as decimals, not as text", () => {
    expect(compareDecimal("10", "9")).toBe(1);
    expect(compareDecimal("0.5", "0.50")).toBe(0);
    expect(compareDecimal("1.25", "1.3")).toBe(-1);
  });
});
