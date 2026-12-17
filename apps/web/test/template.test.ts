// A strategy a human starts from a template is submitted as an agent's would be: the shared
// contract's records, hashed as every reader hashes them.
import { readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vite-plus/test";
import { readAnyManifest, isSource } from "@/lib/manifest";
import {
  formProblem,
  fromTemplate,
  humanSubmitter,
  templateFacts,
  templateKind,
  TEMPLATES,
  type Template,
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
      expect(valid(t.type === "source" ? "source_manifest" : "manifest", manifest)).toBe(true);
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

describe("a data source started from a template", () => {
  // Fixtures: what the release ships is the engine's to change.
  const quotes: Template = {
    id: "quotes",
    type: "source",
    title: "领口报价",
    description: "每五分钟读一次期权报价",
    entry: "quotes:Quotes",
    files: { "quotes.py": "class Quotes: ...\n" },
    hosts: ["www.deribit.com"],
    run: { every_secs: 300, max_age_secs: 60 },
  };
  const keyed: Template = { ...quotes, id: "balances", read_key: true, hosts: undefined };
  const templates = { quotes, balances: keyed };
  const form: TemplateForm = {
    template: "quotes",
    id: "Quotes-001",
    title: " 领口报价 ",
    description: "",
  };

  test("is a code bundle and a source manifest with the template's schedule and hosts, holding no key", async () => {
    const { bundle, manifest } = await fromTemplate(form, templates);
    expect(valid("code_bundle", bundle)).toBe(true);
    expect(valid("source_manifest", manifest)).toBe(true);
    expect(manifest).toEqual({
      version: 1,
      type: "source_manifest",
      id: "Quotes-001",
      title: "领口报价",
      description: "",
      code: { hash: hashOf(bundle), entry: "quotes:Quotes", hosts: ["www.deribit.com"] },
      run: { every_secs: 300, max_age_secs: 60 },
    });
    const read = readAnyManifest(manifest);
    expect(read !== null && isSource(read)).toBe(true);
  });

  test("asks for a read-only key only when its template does", async () => {
    const { manifest } = await fromTemplate({ ...form, template: "balances" }, templates);
    expect(valid("source_manifest", manifest)).toBe(true);
    expect(manifest.read_key).toBe(true);
    expect(manifest.code).not.toHaveProperty("hosts");
    const off = { ...keyed, read_key: false };
    expect(
      (await fromTemplate({ ...form, template: "balances" }, { balances: off })).manifest,
    ).not.toHaveProperty("read_key");
  });

  test("shows on the form what it is, when it reads and whether it holds a key", () => {
    expect(templateKind(quotes)).toBe("数据源");
    expect(templateKind(TEMPLATES.sma_strike)).toBe("策略");
    expect(templateFacts(quotes)).toEqual([
      { label: "读取", value: "每 5 分钟读一次，打开时超过 60 秒就重读" },
      { label: "密钥", value: "不持有密钥" },
    ]);
    expect(templateFacts(keyed)[1]).toEqual({ label: "密钥", value: "持有只读密钥" });
    expect(templateFacts(TEMPLATES.sma_strike!)).toEqual([]);
  });

  test("is refused before anything is sent with a bad id, or from a template without a schedule", async () => {
    expect(formProblem({ ...form, id: "no spaces" }, templates)).toBe(
      "数据源 ID 只能用字母、数字和连字符",
    );
    const { run: _, ...unscheduled } = quotes;
    expect(formProblem(form, { quotes: unscheduled })).toBe("这个模板没有写明何时读取");
    await expect(fromTemplate(form, { quotes: unscheduled })).rejects.toThrow(
      "这个模板没有写明何时读取",
    );
  });
});
