// How an address outside is written down in a manifest, and the times in it that the engine fills in.
import { z } from "zod";

export const SECONDS_IN = { s: 1, m: 60, h: 3600, d: 86_400 } as const;
/** A time the engine fills in, in milliseconds as most sites want it: {now} or {now-30d}. */
export const MOMENT = /^\{now(?:-(\d{1,6})([smhd]))?\}$/;

/** A whole public address as one is written down: no query, no pattern, and nothing that could lead
 * into the engine's own network, such as an IP or a name without a public ending. */
export const address = z
  .string()
  .max(200)
  .regex(
    /^https:\/\/([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(\/[\w.~-]+)*\/?$/,
    "要写完整的 https 网址，不带参数，不能用通配",
  )
  .refine((a) => URL.canParse(a) && new URL(a).href === (a.split("/").length > 3 ? a : `${a}/`), {
    message: "网址写法不规范",
  })
  .refine((a) => !/\.(internal|local|localhost)(\/|$)/.test(a), "不能是内部网址");
