// The one write a human makes to start a strategy from a template: its code bundle, settings
// and manifest go in as an agent's would (same tables, same checks), marked as submitted by
// the signed-in human, and the version waits on the review page for a passkey. Nothing here
// approves or starts anything.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { fromTemplate, type TemplateForm } from "../template.ts";
import { auth } from "./auth.ts";
import { agentEngine, engine } from "./engine-http.ts";

/** The submitter the engine records for a human: never an agent's `agt_` id. */
export const humanSubmitter = (userId: string) => {
  if (!/^[A-Za-z0-9_-]{1,57}$/.test(userId)) throw new Error("无法识别当前用户");
  return `human:${userId}`;
};

async function answer(r: Response): Promise<{ [key: string]: unknown }> {
  const body = (await r.json().catch(() => null)) as { [key: string]: unknown } | null;
  if (!r.ok) {
    const error = body?.error;
    throw new Error(typeof error === "string" ? error : `引擎返回 ${r.status}`);
  }
  return body ?? {};
}

export const startFromTemplate = createServerFn({ method: "POST" })
  .validator((input: TemplateForm) => input)
  .handler(async ({ data }) => {
    const session = await auth().api.getSession({ headers: getRequestHeaders() });
    if (!session) throw new Error("登录已失效，请重新登录");
    const by = humanSubmitter(session.user.id);
    const risk = await answer(await engine(`/v1/risk-files/${encodeURIComponent(data.riskFile)}`));
    const { bundle, settings, manifest } = await fromTemplate(data, String(risk.hash));
    await answer(await agentEngine(by, "POST", ["code-bundles"], { bundle }));
    const stored = await answer(
      await agentEngine(by, "POST", ["manifests"], { manifest, settings }),
    );
    const hash = String(stored.hash);
    await answer(
      await agentEngine(by, "POST", ["enable-requests"], { strategy: manifest.id, manifest: hash }),
    );
    return { hash };
  });
