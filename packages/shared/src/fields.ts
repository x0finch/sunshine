// What a manifest is made of.
import { z } from "zod";

export const slug = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/, "小写字母、数字和连字符，3 到 40 个字符");
export const key = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/);
export const text = z.string().min(1).max(200);
export const field = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_]{0,39}$/, "小写字母开头，字母、数字和下划线");
export const few = <T>(most: number, r: z.ZodType<T>) =>
  r.refine((v) => Object.keys(v as object).length <= most, `最多 ${most} 个`);
const scalar = z.union([z.number(), z.string().max(80)]);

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
  /** What it does again and again by the clock, it does now. */
  callNow: { label: "刷新", danger: false },
  pauseOpen: { label: "暂停开仓", danger: false },
  resumeOpen: { label: "恢复开仓", danger: false },
  takeOff: { label: "下线", danger: true },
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
