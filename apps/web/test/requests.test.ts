// What the passkey signs for "立刻平仓" and "暂停开仓" / "恢复开仓" (#72): the shared contract's
// vectors, built the same way in this browser.
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vite-plus/test";
import { buildCloseRequest, buildPauseRequest, closePositions, holdLeft } from "@/lib/requests";

const CONTRACTS = new URL("../../../contracts/", import.meta.url);
const vector = (name: string) =>
  JSON.parse(readFileSync(new URL(`vectors/${name}`, CONTRACTS), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
for (const name of readdirSync(new URL("schemas/", CONTRACTS)))
  ajv.addSchema(JSON.parse(readFileSync(new URL(`schemas/${name}`, CONTRACTS), "utf8")));
const valid = (schema: string, record: unknown) =>
  ajv.validate(`https://sunshine.local/contracts/${schema}.schema.json`, record) ||
  ajv.errorsText();
const at = (expires: string) => new Date(Date.parse(expires) - 10 * 60_000);

describe("a close request", () => {
  const ONE = vector("close_request.json").valid.find(
    (v: any) => v.name === "one short",
  ).close_request;

  test("is the vector's, byte for byte, from the position the page shows", async () => {
    const built = await buildCloseRequest(
      ONE.body.strategy,
      [{ instrument: "BTC-USD-261225-90000-P.OKX", contracts: "-2" }],
      { nonce: ONE.body.nonce, now: at(ONE.body.expires_at) },
    );
    expect(built).toEqual(ONE);
    expect(valid("close_request", built)).toBe(true);
  });

  test("names each side by its sign and leaves out a flat instrument", () => {
    expect(
      closePositions([
        { instrument: "BTC-USD-261225-90000-P.OKX", contracts: "-2" },
        { instrument: "BTC-USD-261225-95000-C.OKX", contracts: "1.5" },
        { instrument: "BTC-USD-261225-80000-P.OKX", contracts: "0" },
      ]),
    ).toEqual([
      { instrument: "BTC-USD-261225-90000-P", side: "short", contracts: "2" },
      { instrument: "BTC-USD-261225-95000-C", side: "long", contracts: "1.5" },
    ]);
  });
});

describe("a pause request", () => {
  test.each(vector("pause_request.json").valid as { name: string; pause_request: any }[])(
    "is the vector's for $name",
    async ({ pause_request: v }) => {
      const built = await buildPauseRequest(v.body.strategy, v.body.action, {
        nonce: v.body.nonce,
        now: at(v.body.expires_at),
      });
      expect(built).toEqual(v);
      expect(valid("pause_request", built)).toBe(true);
    },
  );
});

test("the hold counts down in whole seconds and stops at zero", () => {
  const stored = "2026-12-11T10:00:00.000Z";
  const t = Date.parse(stored);
  expect(holdLeft(stored, 10, t)).toBe(10);
  expect(holdLeft(stored, 10, t + 1_500)).toBe(9);
  expect(holdLeft(stored, 10, t + 10_000)).toBe(0);
  expect(holdLeft(stored, 10, t + 60_000)).toBe(0);
});
