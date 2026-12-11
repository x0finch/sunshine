// What the passkey signs for "立刻平仓" and "暂停开仓" / "恢复开仓" (#72): the shared contract's
// vectors, built the same way in this browser.
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vite-plus/test";
import {
  approvalStage,
  buildCloseRequest,
  buildPauseRequest,
  closePositions,
  closing,
  holdLeft,
  outcomeLine,
  signerDecimal,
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

describe("a position's size", () => {
  test.each([
    ["-12", "12"],
    ["-12.0", "12"],
    ["12.000", "12"],
    ["1.50", "1.5"],
    ["0.5", "0.5"],
    [".5", "0.5"],
    ["007", "7"],
    ["1E+1", "10"],
    ["-1.5e2", "150"],
    ["2.5E-1", "0.25"],
    [" 3 ", "3"],
  ])("%s is %s in the signer's books", (published, books) => {
    expect(signerDecimal(published)).toBe(books);
  });

  test("anything else is left as it is, for the signer to refuse", () => {
    expect(signerDecimal("abc")).toBe("abc");
    expect(signerDecimal("-")).toBe("-");
  });

  test("a host's published position becomes the signer's form in the request", () => {
    // What a warden publishes is str(Decimal) of what the venue said, venue suffix included.
    expect(
      closePositions([{ instrument: "BTC-USD-261225-90000-P.OKX", contracts: "-12.0" }]),
    ).toEqual([{ instrument: "BTC-USD-261225-90000-P", side: "short", contracts: "12" }]);
  });
});

describe("what became of a request", () => {
  const stored = "2026-12-11T10:00:00.000Z";
  const t = Date.parse(stored);
  const close = (over: Partial<HeldRequest> = {}): HeldRequest => ({
    id: "a".repeat(64),
    kind: "close",
    at: stored,
    undone: false,
    outcomes: {},
    ...over,
  });
  const applied = { outcome: "applied" as const, reason: null, at: stored };

  test("a close carried out after the last report is under way until the host reports again", () => {
    const at = "2026-12-11T10:00:12.000Z";
    const done = close({
      outcomes: { signer: applied, supervisor: { outcome: "applied", reason: null, at } },
    });
    const carried = Date.parse(at);
    expect(closing(done, carried - 30_000, carried + 5_000)).toBe(true);
    expect(closing(done, null, carried + 5_000)).toBe(true);
    // Reported after it was carried out: the positions shown are the new ones.
    expect(closing(done, carried + 1_000, carried + 5_000)).toBe(false);
    // In effect for an hour at most.
    expect(closing(done, carried - 30_000, carried + 60 * 60_000)).toBe(false);
  });

  test("no close is under way unless the supervisor carried one out", () => {
    const refused = { outcome: "refused" as const, reason: "no", at: stored };
    expect(closing(null, null, t)).toBe(false);
    expect(closing(close(), null, t)).toBe(false);
    expect(closing(close({ outcomes: { signer: applied } }), null, t)).toBe(false);
    expect(closing(close({ outcomes: { supervisor: refused } }), null, t)).toBe(false);
    expect(closing(close({ kind: "pause", outcomes: { supervisor: applied } }), null, t)).toBe(
      false,
    );
    expect(closing(close({ undone: true, outcomes: { supervisor: applied } }), null, t)).toBe(
      false,
    );
  });

  test("is held while the hold lasts, then waits for whoever has not said", () => {
    expect(stage(close(), 10, t + 1_000)).toEqual({ kind: "held", left: 9 });
    expect(stage(close(), 10, t + 10_000)).toEqual({
      kind: "waiting",
      on: ["signer", "supervisor"],
    });
    expect(waitingWord(["signer", "supervisor"])).toBe("等待签名机和引擎");
    const one = close({ outcomes: { supervisor: applied } });
    expect(stage(one, 10, t + 11_000)).toEqual({ kind: "waiting", on: ["signer"] });
    expect(waitingWord(["signer"])).toBe("等待签名机");
    expect(
      stage(close({ outcomes: { signer: applied, supervisor: applied } }), 10, t + 11_000),
    ).toEqual({
      kind: "settled",
    });
  });

  test("a pause or a resume waits for the engine only", () => {
    expect(stage(close({ kind: "pause" }), 10, t + 10_000)).toEqual({
      kind: "waiting",
      on: ["supervisor"],
    });
    expect(waitingWord(["supervisor"])).toBe("等待引擎");
    expect(
      stage(close({ kind: "engine_resume", outcomes: { supervisor: applied } }), 10, t),
    ).toEqual({
      kind: "settled",
    });
  });

  test("an undo or a refusal ends the countdown at once", () => {
    expect(stage(close({ undone: true }), 10, t + 1_000).kind).toBe("waiting");
    const refused = { outcome: "refused" as const, reason: "not live", at: stored };
    expect(stage(close({ outcomes: { signer: refused } }), 10, t + 1_000)).toEqual({
      kind: "waiting",
      on: ["supervisor"],
    });
  });

  test("is settled once past its lifetime, whoever said nothing", () => {
    expect(stage(close(), 10, t + 16 * 60_000)).toEqual({ kind: "settled" });
    expect(outcomeLine(close(), t + 16 * 60_000)).toBe("签名机：没有结果 · 引擎：没有结果");
  });

  test("is told as one line, the reason of a refusal included", () => {
    const r = close({
      outcomes: {
        signer: applied,
        supervisor: { outcome: "refused", reason: "Sma-001 is not a running strategy", at: stored },
      },
    });
    expect(outcomeLine(r, t)).toBe(
      "签名机：已生效 · 引擎：已拒绝（Sma-001 is not a running strategy）",
    );
    expect(outcomeLine(close({ kind: "pause" }), t)).toBe("引擎：等待中");
    const undone = { outcome: "undone" as const, reason: null, at: stored };
    const expired = { outcome: "expired" as const, reason: null, at: stored };
    expect(outcomeLine(close({ outcomes: { signer: undone, supervisor: expired } }), t)).toBe(
      "签名机：已撤销 · 引擎：已过期",
    );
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

test("an approved order counts its hold down, then waits for the signer; an undone one says so", () => {
  const approvedAt = "2026-12-11T10:00:00.000Z";
  const t = Date.parse(approvedAt);
  expect(approvalStage({ approvedAt, undone: false }, 10, t + 2_000)).toEqual({
    kind: "held",
    left: 8,
  });
  expect(approvalStage({ approvedAt, undone: false }, 10, t + 10_000)).toEqual({ kind: "waiting" });
  expect(approvalStage({ approvedAt, undone: true }, 10, t + 2_000)).toEqual({ kind: "undone" });
});

test("the hold counts down in whole seconds and stops at zero", () => {
  const stored = "2026-12-11T10:00:00.000Z";
  const t = Date.parse(stored);
  expect(holdLeft(stored, 10, t)).toBe(10);
  expect(holdLeft(stored, 10, t + 1_500)).toBe(9);
  expect(holdLeft(stored, 10, t + 10_000)).toBe(0);
  expect(holdLeft(stored, 10, t + 60_000)).toBe(0);
});
