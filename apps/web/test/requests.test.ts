// What the passkey signs for a press of a strategy's command: the shared contract's
// vectors, built the same way in this browser, and how the run page tells what became of each.
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vite-plus/test";
import {
  buildCommandRequest,
  holdLeft,
  OUTCOME_WORD,
  outcomeLine,
  stage,
  waitingWord,
  type HeldRequest,
} from "@/lib/requests";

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

describe("what became of a press", () => {
  const stored = "2026-12-11T10:00:00.000Z";
  const t = Date.parse(stored);
  const press = (over: Partial<HeldRequest> = {}): HeldRequest => ({
    id: "a".repeat(64),
    command: "leverage",
    data: "2",
    text: "杠杆 2 倍",
    at: stored,
    expires: "2026-12-11T10:10:00.000Z",
    undone: false,
    outcomes: {},
    reply: null,
    ...over,
  });
  const applied = { outcome: "applied" as const, reason: null, at: stored };

  test("every press is held while the hold lasts, then waits for the engine only", () => {
    for (const command of ["pause", "close", "leverage"]) {
      expect(stage(press({ command }), 10, t + 1_000)).toEqual({ kind: "held", left: 9 });
      expect(stage(press({ command }), 10, t + 10_000)).toEqual({
        kind: "waiting",
        on: ["supervisor"],
      });
      expect(stage(press({ command, outcomes: { supervisor: applied } }), 10, t)).toEqual({
        kind: "settled",
      });
    }
    expect(waitingWord(["supervisor"])).toBe("等待策略");
    expect(waitingWord(["supervisor"], "数据源")).toBe("等待数据源");
  });

  test("an undo or a refusal ends the countdown at once", () => {
    expect(stage(press({ undone: true }), 10, t + 1_000).kind).toBe("waiting");
  });

  test("is settled once past its lifetime, whoever said nothing", () => {
    expect(stage(press(), 10, t + 16 * 60_000)).toEqual({ kind: "settled" });
    expect(outcomeLine(press(), t + 16 * 60_000)).toBe("没有结果");
  });

  test("is settled once its signature expires, not some minutes later", () => {
    expect(stage(press(), 10, t + 9 * 60_000).kind).toBe("waiting");
    expect(stage(press(), 10, t + 10 * 60_000)).toEqual({ kind: "settled" });
    expect(outcomeLine(press(), t + 11 * 60_000)).toBe("没有结果");
  });

  test("is told as one line, the reason of a refusal included", () => {
    const r = press({
      outcomes: {
        supervisor: {
          outcome: "refused",
          reason: "Sma-001 is not a strategy put live",
          at: stored,
        },
      },
    });
    expect(outcomeLine(r, t)).toBe("已拒绝（Sma-001 is not a strategy put live）");
    expect(outcomeLine(press(), t)).toBe("等待中");
    expect(outcomeLine(press({ outcomes: { supervisor: applied } }), t)).toBe("已交给策略");
    expect(outcomeLine(press({ outcomes: { supervisor: applied } }), t, "数据源")).toBe(
      "已交给数据源",
    );
    const undone = { outcome: "undone" as const, reason: null, at: stored };
    expect(outcomeLine(press({ outcomes: { supervisor: undone } }), t)).toBe("已撤销");
  });
});

describe("a command request", () => {
  test.each(vector("command_request.json").valid as { name: string; command_request: any }[])(
    "is the vector's for $name",
    async ({ command_request: v }) => {
      const built = await buildCommandRequest(
        v.body.strategy,
        v.body.command,
        v.body.data,
        v.body.text,
        { nonce: v.body.nonce, now: at(v.body.expires_at) },
      );
      expect(built).toEqual(v);
      expect(valid("command_request", built)).toBe(true);
    },
  );
});

test("names every outcome a holder may record, and no other", () => {
  const contract = JSON.parse(
    readFileSync(new URL("../../../contracts/request_outcomes.json", import.meta.url), "utf8"),
  ) as { outcomes: { id: string }[] };
  expect(Object.keys(OUTCOME_WORD).sort()).toEqual(contract.outcomes.map((o) => o.id).sort());
});

test("the hold counts down in whole seconds and stops at zero", () => {
  const stored = "2026-12-11T10:00:00.000Z";
  const t = Date.parse(stored);
  expect(holdLeft(stored, 10, t)).toBe(10);
  expect(holdLeft(stored, 10, t + 1_500)).toBe(9);
  expect(holdLeft(stored, 10, t + 10_000)).toBe(0);
  expect(holdLeft(stored, 10, t + 60_000)).toBe(0);
});
