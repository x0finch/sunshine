// A strategy a human starts from a template is submitted as an agent's would be: the shared
// contract's records, hashed as every reader hashes them.
import { readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vite-plus/test";
import {
  formProblem,
  fromTemplate,
  humanSubmitter,
  TEMPLATES,
  type TemplateForm,
} from "@/lib/template";
import { hashOf } from "./helpers/agent-reads.ts";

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
  title: "Sell two-week BTC options at the 30-day average",
  description: "",
};

describe("a strategy started from a template", () => {
  test("is a code bundle and a hosted manifest of name, title, description and code", async () => {
    const { bundle, manifest } = await fromTemplate(FORM);
    expect(valid("code_bundle", bundle)).toBe(true);
    expect(valid("manifest", manifest)).toBe(true);
    expect(Object.keys(manifest).sort()).toEqual(
      ["code", "description", "id", "title", "type", "version"].sort(),
    );
    expect(manifest.code).toEqual({ hash: hashOf(bundle), entry: TEMPLATES.sma_strike!.entry });
    // The settings the seller reads travel in its code.
    expect(Object.keys(bundle.files as object)).toContain("settings.json");
  });

  test("can be started from every template the release ships, each under its own title", async () => {
    const shipped = readdirSync(new URL("templates/", CONTRACTS)).map((f) => basename(f, ".json"));
    expect(Object.keys(TEMPLATES).sort()).toEqual(shipped.sort());
    for (const t of Object.values(TEMPLATES)) {
      const { bundle, manifest } = await fromTemplate({
        template: t.id,
        id: "Any-001",
        title: t.title,
        description: t.description,
      });
      expect(valid("code_bundle", bundle)).toBe(true);
      expect(valid("manifest", manifest)).toBe(true);
      expect((manifest.code as { hosts?: string[] }).hosts).toEqual(t.hosts);
    }
  });

  test("names the hosts its template's code reaches, for the human to approve", async () => {
    const reaching = { ...TEMPLATES.sma_strike!, id: "reaching", hosts: ["www.deribit.com"] };
    const { bundle, manifest } = await fromTemplate(
      { ...FORM, template: "reaching" },
      { reaching },
    );
    expect(valid("manifest", manifest)).toBe(true);
    expect(manifest.code).toEqual({
      hash: hashOf(bundle),
      entry: reaching.entry,
      hosts: ["www.deribit.com"],
    });
  });

  test("is refused before anything is sent when the form is wrong", async () => {
    expect(formProblem({ ...FORM, title: " " })).toBe("请填写标题");
    expect(formProblem({ ...FORM, template: "nothing" })).toBe("没有这个模板");
    expect(formProblem({ ...FORM, template: "" })).toBe("请选择模板");
    expect(formProblem({ ...FORM, template: "constructor" })).toBe("没有这个模板");
    await expect(fromTemplate({ ...FORM, id: "no spaces" })).rejects.toThrow("策略 ID");
  });

  test("is recorded as the human's, never under an agent's id", () => {
    expect(humanSubmitter("u1Ab_-")).toBe("human:u1Ab_-");
    expect(() => humanSubmitter("agt/../x")).toThrow("无法识别当前用户");
  });
});
