// Any other site there is: it takes no secret. Which address, and what stands in it, the owner approved
// with the strategy's version.
import type { Specs } from "@sunshine/shared/services";
import type { Service } from "./service.ts";

export const web: Service<Specs["web"]> = {
  title: "外部网站",
  reach: "public",
  signs: null,
  tools: {
    fetch({ url, ...given }, on) {
      const words = new URLSearchParams(Object.entries(given).map(([k, v]) => [k, String(v)]));
      return on.fetch(words.size ? `${url}?${words.toString()}` : url);
    },
  },
};
