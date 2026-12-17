// A strategy a human starts from one of the release's templates (contracts/templates): the
// same code bundle and manifest an agent would submit, built from the console's form. A
// strategy is its name, title, description and code; the code bundle carries its settings
// (`settings.json`). Where it trades and its keys are chosen when it is enabled.
import { itemHash } from "./item-hash";
import type { Json } from "./json";

export interface Template {
  id: string;
  title: string;
  description: string;
  entry: string;
  files: Record<string, string>;
  /** The hosts its code reaches besides the venue; they go into the manifest it is given. */
  hosts?: string[];
}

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
  if (!STRATEGY.test(form.id)) return "策略 ID 只能用字母、数字和连字符";
  if (form.title.trim() === "") return "请填写标题";
  return null;
}

export async function fromTemplate(form: TemplateForm, templates = TEMPLATES): Promise<Submission> {
  const problem = formProblem(form, templates);
  if (problem !== null) throw new Error(problem);
  const template = templates[form.template]!;
  const hosts = template.hosts ?? [];
  const bundle = { version: 1, type: "code_bundle", files: template.files };
  const manifest = {
    version: 2,
    type: "strategy_manifest",
    id: form.id,
    title: form.title.trim(),
    description: form.description.trim(),
    code: {
      hash: await itemHash(bundle),
      entry: template.entry,
      ...(hosts.length > 0 ? { hosts } : {}),
    },
  };
  return { bundle, manifest };
}

/** The submitter recorded for a human: never an agent's `agt_` id. */
export const humanSubmitter = (userId: string) => {
  if (!/^[A-Za-z0-9_-]{1,57}$/.test(userId)) throw new Error("无法识别当前用户");
  return `human:${userId}`;
};
