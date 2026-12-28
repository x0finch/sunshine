// What a manifest is made of.
import { z } from "zod";

export const slug = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/, "小写字母、数字和连字符，3 到 40 个字符");
export const key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export const text = z.string().min(1).max(200);
export const field = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_]{0,39}$/, "小写字母开头，字母、数字和下划线");
export const few = <T>(most: number, r: z.ZodType<T>) =>
  r.refine((v) => Object.keys(v as object).length <= most, `最多 ${most} 个`);
export const SECONDS_IN = { s: 1, m: 60, h: 3600, d: 86_400 } as const;
/** A time the engine fills in, in milliseconds as most sites want it: {now} or {now-30d}. */
export const MOMENT = /^\{now(?:-(\d{1,6})([smhd]))?\}$/;
export const scalar = z.union([z.number(), z.string().max(80)]);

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

export const Param = z.strictObject({
  label: text,
  unit: z.string().max(12).default(""),
  default: scalar,
  options: z.array(scalar).min(2).max(12).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().positive().optional(),
});
export type Param = z.infer<typeof Param>;

/** Commands every strategy has, which the platform itself runs. */
export const PLATFORM_COMMANDS: Record<string, { label: string; danger: boolean }> = {
  pause_open: { label: "暂停开仓", danger: false },
  resume_open: { label: "恢复开仓", danger: false },
  take_off: { label: "下线", danger: true },
  start: { label: "重新上线", danger: false },
};

/** 0.3 is three steps of 0.1, whatever a plain number makes of that. */
const onStep = (v: number, from: number, step: number): boolean => {
  const steps = (v - from) / step;
  return Math.abs(steps - Math.round(steps)) < 1e-6;
};

export function inRange(p: Param, v: unknown): boolean {
  if (p.options !== undefined) return p.options.includes(v as string | number);
  if (typeof p.default === "string") return typeof v === "string" && v.length <= 80;
  return (
    typeof v === "number" &&
    Number.isFinite(v) &&
    v >= (p.min ?? -Infinity) &&
    v <= (p.max ?? Infinity) &&
    (p.step === undefined || onStep(v, p.min ?? 0, p.step))
  );
}
