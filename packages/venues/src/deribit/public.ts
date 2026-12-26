import { z } from "zod";
import type { Feed } from "../public.ts";

const milliseconds = z.string().regex(/^\d{13}$/);
const range = { start_timestamp: milliseconds, end_timestamp: milliseconds };

export const deribit: Feed = {
  host: "https://www.deribit.com",
  paths: {
    "/api/v2/public/get_volatility_index_data": z
      .strictObject({
        currency: z.enum(["BTC", "ETH"]),
        ...range,
        resolution: z.enum(["3600", "43200", "1D"]),
      })
      .describe("its 30-day implied volatility index, at most 1000 points at once"),
    "/api/v2/public/get_tradingview_chart_data": z
      .strictObject({
        instrument_name: z.enum(["BTC-PERPETUAL", "ETH-PERPETUAL"]),
        ...range,
        resolution: z.enum(["1", "5", "15", "60", "1D"]),
      })
      .describe("prices of its perpetual over years, at most 5000 candles at once"),
  },
};
