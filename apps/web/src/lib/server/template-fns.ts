// The one write a human makes to start a strategy from a template, as the signed-in human
// (`template-start.ts`); the version then waits on the review page for a passkey.
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { humanSubmitter, type TemplateForm } from "../template.ts";
import { auth } from "./auth.ts";
import { consoleService } from "./console.ts";
import { Refusal } from "./service.ts";
import { startFromTemplateAs } from "./template-start.ts";

export const startFromTemplate = createServerFn({ method: "POST" })
  .validator((input: TemplateForm) => input)
  .handler(async ({ data }) => {
    const session = await auth().api.getSession({ headers: getRequestHeaders() });
    if (!session) throw new Error("登录已失效，请重新登录");
    const by = humanSubmitter(session.user.id);
    try {
      return await startFromTemplateAs(consoleService(), by, data);
    } catch (e) {
      if (e instanceof Refusal) throw new Error(e.message);
      throw e;
    }
  });
