// Any other site there is, as a service: it takes no secret and the platform knows none of them. Which
// address, and what stands in it, the owner approved with the strategy's version.
import { z } from "zod";
import { address, SECONDS_IN } from "../common/address.ts";
import { toolsFor, type Service } from "../common/tool.ts";

const secrets = {};
const tool = toolsFor(secrets);

export const web = {
  title: "外部网站",
  origins: "public",
  secrets,
  signs: null,
  tools: {
    fetch: tool({
      title: "读",
      description: `one outside address, https, answering JSON. Its line has also
      as      the name it gets: "as": "dvol" is ctx.web.dvol()
      fixed   {"url": the whole address without a query, and each of its parameters}. "{now}" and "{now-30d}"
              (${Object.keys(SECONDS_IN).join(", ")}) are times the engine fills in, in milliseconds
      free    names of parameters your code fills in: ctx.web.dvol({name: value}). Never for a strategy that
              sees the account or trades, nor for one that ever did: its state would leave with them. Write
              one line for each address then`,
      inputSchema: z.object({ url: address }).catchall(z.union([z.string(), z.number()])),
      outputSchema: z.unknown(),
      annotations: { readOnlyHint: true, openWorldHint: true },
      secrets: [],
      call({ url, ...given }, on) {
        const words = new URLSearchParams(Object.entries(given).map(([k, v]) => [k, String(v)]));
        return on.fetch(words.size ? `${url}?${words.toString()}` : url);
      },
    }),
  },
} satisfies Service<typeof secrets>;
