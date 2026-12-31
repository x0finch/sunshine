import { secretOf, secretWord } from "@sunshine/capabilities/sign";
import type { StrategyRecord, Transition } from "@sunshine/shared/records";
import type { Board } from "@sunshine/shared/views";

export function ago(at: string): string {
  const s = (Date.now() - Date.parse(at)) / 1000;
  if (Number.isNaN(s)) return "";
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86_400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86_400)} 天前`;
}

/** The day, with the year only when it is another one. */
export function date(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const day = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === new Date().getFullYear() ? day : `${d.getFullYear()}/${day}`;
}

export function left(until: string): string {
  const s = Math.max(0, Math.floor((Date.parse(until) - Date.now()) / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)} 小时`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A moment as one says it, to the hour. */
export function hour(at: number): string {
  const d = new Date(at);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${d.getHours()} 点`;
}
/** A day so many days back, as one says it. */
export function dayBack(back: number): string {
  const d = new Date(Date.now() - back * 86_400_000);
  return back ? `${d.getMonth() + 1} 月 ${d.getDate()} 日` : "今天";
}
/** The colour of a gain or a loss; a strategy may write its own as words, such as `+0.0047 BTC`. */
export const tone = (v: unknown): string => {
  const n = typeof v === "string" ? parseFloat(v.replace("−", "-")) : v;
  return typeof n !== "number" || !n ? "text-muted-foreground" : n > 0 ? "text-gain" : "text-loss";
};

/** The engine has it: until then orders may still go out. */
/** Whether one that runs last worked more than a day before the page was read. */
export const isLate = (s: StrategyRecord, readAt: number): boolean =>
  s.state !== "off" && readAt - Date.parse(s.updatedAt) > 86_400_000;
export const isStopped = (b?: Board): boolean => b?.engine?.stop === "stopped";
/** The three a list of strategies is sorted into; paused is whatever may not open a position. */
export const STANDING = { running: "运行中", paused: "暂停中", off: "已下线" } as const;
export const standing = (s: StrategyRecord, stopped: boolean): keyof typeof STANDING =>
  s.state === "off" ? "off" : stopped || s.opens === "paused" ? "paused" : "running";

const ORDER: Record<string, [who: string, what: string]> = {
  SIGNED: ["你", "签了名"],
  SEND_DONE: ["引擎", "发出订单"],
  NO_ANSWER: ["交易所", "没有回复，引擎改为查询"],
  RESTARTED: ["引擎", "重启，改为查询"],
  FILL_FOUND: ["交易所", "成交"],
  NOT_FOUND: ["引擎", "确认没有成交，可以重签"],
  REJECTED: ["你", "拒绝"],
  EXPIRED: ["引擎", "建议单过期"],
  WITHDRAWN: ["引擎", "撤回"],
  STOPPED: ["你", "按下紧急停止，引擎改为查询"],
  CANCEL_FOUND: ["交易所", "取消，没有成交"],
  REFUSED: ["交易所", "拒绝"],
};
const VERSION: Record<string, [string, string]> = {
  APPROVED: ["你", "批准"],
  REJECTED: ["你", "拒绝"],
  OTHER_CURRENT: ["你", "切换到了别的版本"],
  ROLL_BACK: ["你", "回退到这个版本"],
  BANNED: ["你", "禁用"],
};
/** Who did it and what, to the owner as `你` and to anyone else as who it was. */
export const story = (t: Transition, owner: boolean): [string, string] => {
  const [who, what] = (t.machine === "order" ? ORDER : VERSION)[t.event] ?? ["引擎", t.event];
  return [who === "你" && !owner ? "管理员" : who, what];
};

const SIGNED_BY = { manual: "你下单时签名用", auto: "引擎查询用" } as const;
/** What a key is for, by who signs with it. */
export const useOf = (capability: string, secret: string): string => {
  const { signing } = secretOf(capability, secret) ?? { signing: "manual" as const };
  return `${secretWord(capability, secret)}，${SIGNED_BY[signing]}`;
};

const ORDER_NOW: Record<string, string> = {
  recorded: "已签名，引擎正在发送",
  sent: "已发出，等交易所回复",
  checking: "没收到回复。只查询，不重发",
  filled: "已成交",
  unfilled: "没有成交",
  rejected: "你拒绝了这张单",
  void: "这张单已作废",
};

export const orderNow = (state: string, owner: boolean): string =>
  (ORDER_NOW[state] ?? "").replace("你", owner ? "你" : "管理员");

/** Above what the phone cannot read from the request itself. */
export const ESTIMATED = "引擎算的，仅供参考";
/** Above what a strategy says of its own order: the risk it names is its word and no figure of ours. */
export const UNCHECKED = "策略的说明，平台没有核对";
