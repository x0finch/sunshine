// Public figures a strategy may read beside its venue's. No key goes there. The query is held to what
// each of them takes, so that nothing a strategy knows of the account can be put in it.
import { z } from "zod";

const milliseconds = z.string().regex(/^\d{13}$/);
export const SOURCES = {
  "https://www.deribit.com/api/v2/public/get_volatility_index_data": z
    .strictObject({
      currency: z.enum(["BTC", "ETH"]),
      start_timestamp: milliseconds,
      end_timestamp: milliseconds,
      resolution: z.enum(["3600", "43200", "1D"]),
    })
    .describe("Deribit's 30-day implied volatility index"),
  "https://api.alternative.me/fng/": z
    .strictObject({ limit: z.string().regex(/^\d{1,4}$/) })
    .describe("the Crypto Fear & Greed index, one figure a day"),
} as const;
