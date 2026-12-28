// Any other site there is: the platform knows none of them.
import { z } from "zod";
import { address, SECONDS_IN } from "../common/address.ts";
import type { ServiceSpec } from "../common/spec.ts";

const Fetch = z.object({ url: address }).catchall(z.union([z.string(), z.number()]));

export const web = {
  secrets: {},
  tools: {
    fetch: {
      title: "读",
      guide: `one outside address, https, answering JSON. Its line has also
      as      the name it gets: "as": "dvol" is ctx.web.dvol()
      fixed   {"url": the whole address without a query, and each of its parameters}. "{now}" and "{now-30d}"
              (${Object.keys(SECONDS_IN).join(", ")}) are times the engine fills in, in milliseconds
      free    names of parameters your code fills in: ctx.web.dvol({name: value}). Never for a strategy that
              sees the account or trades, nor for one that ever did: its state would leave with them. Write
              one line for each address then`,
      secrets: [],
      outside: true,
      ...{ input: Fetch, output: z.unknown() },
    },
  },
} as const satisfies ServiceSpec;
