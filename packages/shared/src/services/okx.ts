// OKX as a strategy, the owner and the platform have it: which of its keys each tool takes.
import { z } from "zod";
import { SIGNERS } from "@sunshine/exchanges/request";
import { Orders, Read, type ServiceSpec } from "./spec.ts";

const { secrets, publicPaths, privatePaths } = SIGNERS.okx;

export const okx = {
  secrets,
  tools: {
    readMarket: {
      title: "读 OKX 行情",
      guide: `OKX's public data: any path under ${publicPaths.join(" or ")}`,
      secrets: [],
      outside: false,
      ...{ input: Read, output: z.array(z.unknown()) },
    },
    readAccount: {
      title: "能看到你在 OKX 的账户",
      guide: `the owner's account, read only: ${privatePaths.join(", ")}`,
      secrets: ["read"],
      outside: false,
      ...{ input: Read, output: z.array(z.unknown()) },
    },
    proposeOrder: {
      title: "能请你签订单",
      guide: "proposing orders; ctx.okx.followOrder comes with it",
      // The platform looks orders and positions up with the read-only one.
      secrets: ["trade", "read"],
      outside: false,
      brings: ["followOrder"],
      ...Orders.propose,
    },
    followOrder: {
      title: "接着跟自己提过的单",
      guide: "",
      secrets: ["trade", "read"],
      outside: false,
      ...Orders.follow,
    },
  },
} as const satisfies ServiceSpec;
