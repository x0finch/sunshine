// The one write a human makes to start a strategy from a template: its code bundle, settings
// and manifest go in as an agent's would (same tables, same checks), marked as submitted by
// the signed-in human, and the version waits on the review page for a passkey. Nothing here
// approves or starts anything.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { fromTemplate, type TemplateForm } from "../template.ts";
import { auth } from "./auth.ts";
import { consoleService } from "./console.ts";
import { Refusal } from "./service.ts";

/** The submitter recorded for a human: never an agent's `agt_` id. */
export const humanSubmitter = (userId: string) => {
  if (!/^[A-Za-z0-9_-]{1,57}$/.test(userId)) throw new Error("无法识别当前用户");
  return `human:${userId}`;
};

export const startFromTemplate = createServerFn({ method: "POST" })
  .validator((input: TemplateForm) => input)
  .handler(async ({ data }) => {
    const session = await auth().api.getSession({ headers: getRequestHeaders() });
    if (!session) throw new Error("登录已失效，请重新登录");
    const by = humanSubmitter(session.user.id);
    const s = consoleService();
    try {
      const risk = await s.riskFile(data.riskFile);
      if (risk === null) throw new Error(`风控文件 ${data.riskFile} 不在当前版本中`);
      const { bundle, settings, manifest } = await fromTemplate(data, risk.hash);
      await s.submitBundle(by, { bundle });
      const { hash } = await s.submitManifest(by, { manifest, settings });
      await s.requestEnable(by, { strategy: manifest.id, manifest: hash });
      return { hash };
    } catch (e) {
      if (e instanceof Refusal) throw new Error(e.message);
      throw e;
    }
  });
