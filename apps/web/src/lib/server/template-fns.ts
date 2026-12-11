// The one write a human makes to start a strategy from a template, as the signed-in human
// (`template-start.ts`); the version then waits on the review page for a passkey.
import { createServerFn } from "@tanstack/react-start";
import { humanSubmitter, type TemplateForm } from "../template.ts";
import { consoleService } from "./console.ts";
import { Refusal } from "./service.ts";
import { requireHuman } from "./session.ts";
import { startFromTemplateAs } from "./template-start.ts";

export const startFromTemplate = createServerFn({ method: "POST" })
  .validator((input: TemplateForm) => input)
  .handler(async ({ data }) => {
    const by = humanSubmitter(await requireHuman());
    try {
      return await startFromTemplateAs(consoleService(), by, data);
    } catch (e) {
      if (e instanceof Refusal) throw new Error(e.message);
      throw e;
    }
  });
