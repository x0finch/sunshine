// What starting a strategy or a data source from a template writes, for the human `by` (`humanSubmitter`): its
// code bundle and manifest go in as an agent's would (same tables, same checks), and the
// version asks to be enabled. Nothing here approves or starts anything.
import { TEMPLATES, fromTemplate, type TemplateForm } from "../template.ts";
import type { ConsoleService } from "./service.ts";

export async function startFromTemplateAs(
  s: ConsoleService,
  by: string,
  form: TemplateForm,
  templates = TEMPLATES,
): Promise<{ hash: string }> {
  const { bundle, manifest } = await fromTemplate(form, templates);
  await s.submitBundle(by, { bundle });
  const { hash } = await s.submitManifest(by, { manifest });
  await s.requestEnable(by, { strategy: form.id, manifest: hash });
  return { hash };
}
