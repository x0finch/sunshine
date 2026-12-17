// A strategy or a data source a human starts from one of the release's templates
// (contracts/templates): the same code bundle and manifest an agent would submit, built from the
// console's form. A strategy is its name, title, description and code; the code bundle carries
// its settings (`settings.json`). Where it trades and its keys are chosen when it is enabled. A
// template of type `source` yields a data source: its schedule and whether it holds a read-only
// key come from the template.
import { itemHash } from "./item-hash";
import type { Json } from "./json";
import { KIND, READ_KEY_WORD, scheduleText } from "./manifest.ts";

export interface Template {
  id: string;
  title: string;
  description: string;
  entry: string;
  files: Record<string, string>;
  /** The hosts its code reaches besides the venue; they go into the manifest it is given. */
  hosts?: string[];
  /** `source`: hosted code that only reads and reports. Left out, a strategy. */
  type?: "source";
  /** A source's schedule (source_manifest.schema.json `run`). */
  run?: { every_secs?: number; max_age_secs?: number };
  /** Whether a source is handed a read-only key when it is enabled. */
  read_key?: boolean;
}

/** What a template makes, as the form names it: 策略 or 数据源. */
export const templateKind = (t: Template | undefined): string =>
  t?.type === "source" ? KIND.source : KIND.strategy;

// Every template the release ships, read when the console is built.
const shipped = import.meta.glob<Template>("../../../../contracts/templates/*.json", {
  eager: true,
  import: "default",
});

export const TEMPLATES: Record<string, Template> = Object.fromEntries(
  Object.values(shipped)
    .map((t) => [t.id, t] as const)
    .sort(([a], [b]) => a.localeCompare(b)),
);

/** A strategy id in the shape the form asks for, from the template's: `sma_strike` → `SmaStrike-001`. */
export const exampleId = (template: string): string =>
  `${template
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("")}-001`;

/** What the form says of a source template before it is submitted: when it reads, and its key. */
export const templateFacts = (t: Template): { label: string; value: string }[] =>
  t.type !== "source" || t.run === undefined
    ? []
    : [
        { label: "读取", value: scheduleText(t.run) },
        { label: "密钥", value: t.read_key === true ? READ_KEY_WORD.held : READ_KEY_WORD.none },
      ];

export interface TemplateForm {
  template: string;
  id: string;
  title: string;
  description: string;
}

export interface Submission {
  bundle: { [key: string]: Json };
  manifest: { [key: string]: Json };
}

const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** Why the form cannot be submitted, in the console's words; null when it can. */
export function formProblem(form: TemplateForm, templates = TEMPLATES): string | null {
  if (form.template === "") return "请选择模板";
  if (!Object.hasOwn(templates, form.template)) return "没有这个模板";
  if (!STRATEGY.test(form.id))
    return `${templateKind(templates[form.template])} ID 只能用字母、数字和连字符`;
  if (templates[form.template]!.type === "source" && templates[form.template]!.run === undefined)
    return "这个模板没有写明何时读取";
  if (form.title.trim() === "") return "请填写标题";
  return null;
}

export async function fromTemplate(form: TemplateForm, templates = TEMPLATES): Promise<Submission> {
  const problem = formProblem(form, templates);
  if (problem !== null) throw new Error(problem);
  const template = templates[form.template]!;
  const hosts = template.hosts ?? [];
  const bundle = { version: 1, type: "code_bundle", files: template.files };
  const named = {
    id: form.id,
    title: form.title.trim(),
    description: form.description.trim(),
    code: {
      hash: await itemHash(bundle),
      entry: template.entry,
      ...(hosts.length > 0 ? { hosts } : {}),
    },
  };
  if (template.type !== "source")
    return { bundle, manifest: { version: 2, type: "strategy_manifest", ...named } };
  const manifest = {
    version: 1,
    type: "source_manifest",
    ...named,
    ...(template.read_key === true ? { read_key: true } : {}),
    run: { ...template.run },
  };
  return { bundle, manifest };
}

/** The submitter recorded for a human: never an agent's `agt_` id. */
export const humanSubmitter = (userId: string) => {
  if (!/^[A-Za-z0-9_-]{1,57}$/.test(userId)) throw new Error("无法识别当前用户");
  return `human:${userId}`;
};
