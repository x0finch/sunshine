import type { Transition } from "@sunshine/shared/records";

export function ago(at: string): string {
  const s = (Date.now() - Date.parse(at)) / 1000;
  if (Number.isNaN(s)) return "";
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86_400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86_400)} 天前`;
}

export function left(until: string): string {
  const s = Math.max(0, Math.floor((Date.parse(until) - Date.now()) / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)} 小时`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function money(n: unknown): string {
  if (typeof n !== "number") return "";
  const text = Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return n === 0 ? "$0" : `${n > 0 ? "+" : "−"}$${text}`;
}
export const tone = (n: unknown): string =>
  typeof n !== "number" || n === 0 ? "text-muted-foreground" : n > 0 ? "text-gain" : "text-loss";

export const KINDS = { code: "代码策略", agent: "Agent 策略", monitor: "监控" } as const;

const ORDER: Record<string, [who: string, what: string]> = {
  SIGNED: ["你", "签了名"],
  SEND_DONE: ["引擎", "发出订单"],
  NO_ANSWER: ["交易所", "没有回复，引擎改为查询"],
  RESTARTED: ["引擎", "重启，改为查询"],
  FILL_FOUND: ["交易所", "成交"],
  NOT_FOUND: ["引擎", "确认没有成交，可以重签"],
  REJECTED: ["你", "拒绝"],
  EXPIRED: ["引擎", "建议单过期"],
  WITHDRAWN: ["引擎", "撤回，因为参数、开关或版本变了，或者策略收回了它"],
  STOPPED: ["你", "按下紧急停止，引擎改为查询"],
  CANCEL_FOUND: ["交易所", "取消，没有成交"],
  REFUSED: ["交易所", "拒绝"],
};
const VERSION: Record<string, [string, string]> = {
  APPROVED: ["你", "批准"],
  REJECTED: ["你", "拒绝"],
  NEWER_SUBMITTED: ["Agent", "提交了更新的版本，这个关闭"],
  OTHER_CURRENT: ["你", "切换到了别的版本"],
  ROLL_BACK: ["你", "回退到这个版本"],
  BANNED: ["你", "禁用"],
};
export const story = (t: Transition): [string, string] =>
  (t.machine === "order" ? ORDER : VERSION)[t.event] ?? ["引擎", t.event];

export const ROLE = { trade: "交易", read: "只读" } as const;

export const ORDER_NOW: Record<string, string> = {
  recorded: "已签名，引擎正在发送",
  sent: "已发出，等交易所回复",
  checking: "没收到回复。只查询，不重发",
  filled: "已成交",
  unfilled: "没有成交，额度已释放",
  rejected: "你拒绝了这张单",
  void: "这张单已作废",
};
