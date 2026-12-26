import type { PublicSource } from "../public.ts";

/** The Crypto Fear & Greed index. */
export const alternative: PublicSource = {
  hosts: { "/fng": "https://api.alternative.me" },
  publicPaths: ["/fng"],
};
