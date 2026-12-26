import type { PublicSource } from "../public.ts";

export const deribit: PublicSource = {
  hosts: { "/api/v2/": "https://www.deribit.com" },
  publicPaths: ["/api/v2/public"],
};
