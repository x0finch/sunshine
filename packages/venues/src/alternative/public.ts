import { z } from "zod";
import type { Feed } from "../public.ts";

export const alternative: Feed = {
  host: "https://api.alternative.me",
  paths: {
    "/fng/": z
      .strictObject({ limit: z.string().regex(/^\d{1,4}$/) })
      .describe("the Crypto Fear & Greed index, one figure a day"),
  },
};
