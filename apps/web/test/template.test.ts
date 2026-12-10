// A strategy a human starts from a template is submitted as an agent's would be: the shared
// contract's records, hashed as every reader hashes them.
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vite-plus/test";
import { formProblem, fromTemplate, humanSubmitter, type TemplateForm } from "@/lib/template";

import { hashOf, riskText, sha256 } from "./helpers/agent-reads.ts";

const CONTRACTS = new URL("../../../contracts/", import.meta.url);
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
for (const name of readdirSync(new URL("schemas/", CONTRACTS)))
  ajv.addSchema(JSON.parse(readFileSync(new URL(`schemas/${name}`, CONTRACTS), "utf8")));
const valid = (schema: string, record: unknown) =>
  ajv.validate(`https://sunshine.local/contracts/${schema}.schema.json`, record) ||
  ajv.errorsText();

const FORM: TemplateForm = {
  template: "sma_strike",
  id: "SmaStrike-002",
  subaccount: "sma",
  subaccountUid: "448801",
  settingsFile: "strategy.sma_strike.yaml",
  checkTime: "09:00",
  riskFile: "risk.yaml",
  instruments: "BTC-USD-",
  maxSize: "1",
  priceBand: "0.05",
  maxOrdersPerDay: "4",
  maxOpenContracts: "1",
  maxNotional: "1",
};
const RISK = sha256(riskText("risk.yaml"));

describe("a strategy started from a template", () => {
  test("is a code bundle, settings and a hosted manifest the contract accepts", async () => {
    const { bundle, settings, manifest } = await fromTemplate(FORM, RISK);
    expect(valid("code_bundle", bundle)).toBe(true);
    expect(valid("manifest", manifest)).toBe(true);
    expect(manifest.code).toEqual({ hash: hashOf(bundle), entry: "strategy:SmaStrike" });
    expect(manifest.settings_hash).toBe(hashOf(settings));
    expect(settings).toEqual({
      settings_file: "strategy.sma_strike.yaml",
      check_time_utc: "09:00",
    });
    expect(manifest.hosts).toEqual(["www.okx.com", "ws.okx.com"]);
    expect(manifest.previous).toBeNull();
    expect(manifest.subaccount_uid).toBe("448801");
  });

  test("without a check time keeps the settings file's", async () => {
    const { settings } = await fromTemplate({ ...FORM, checkTime: "" }, RISK);
    expect(settings).toEqual({ settings_file: "strategy.sma_strike.yaml" });
  });

  test("is refused before anything is sent when the form is wrong", async () => {
    expect(formProblem({ ...FORM, checkTime: "9am" })).toBe("检查时间格式为 HH:MM");
    expect(formProblem({ ...FORM, maxSize: "-1" })).toBe("限额必须是数字");
    expect(formProblem({ ...FORM, subaccountUid: "sub-01" })).toBe("子账户 UID 只能是数字");
    await expect(fromTemplate({ ...FORM, id: "no spaces" }, RISK)).rejects.toThrow("策略 ID");
  });

  test("is recorded as the human's, never under an agent's id", () => {
    expect(humanSubmitter("u1Ab_-")).toBe("human:u1Ab_-");
    expect(() => humanSubmitter("agt/../x")).toThrow("无法识别当前用户");
  });
});
