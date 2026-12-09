// What starting a strategy from a template writes, for the human `by` (`humanSubmitter`): its
// code bundle, settings and manifest go in as an agent's would (same tables, same checks), and
// the version asks to be enabled. Nothing here approves or starts anything.
import { fromTemplate, type TemplateForm } from "../template.ts";
import type { ConsoleService } from "./service.ts";

export async function startFromTemplateAs(
  s: ConsoleService,
  by: string,
  form: TemplateForm,
): Promise<{ hash: string }> {
  const risk = await s.riskFile(form.riskFile);
  if (risk === null) throw new Error(`风控文件 ${form.riskFile} 不在当前版本中`);
  const { bundle, settings, manifest } = await fromTemplate(form, risk.hash);
  await s.submitBundle(by, { bundle });
  const { hash } = await s.submitManifest(by, { manifest, settings });
  await s.requestEnable(by, { strategy: manifest.id, manifest: hash });
  return { hash };
}
