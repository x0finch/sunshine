// Every text a human reads from the signer's Telegram bot, in Chinese, as the engine keeps its
// own in obs/zh.py. Built only from what the signer itself checked, never from item-store text.
import type { NoticeKind } from "./order.ts";
import type { KeyRequestBody } from "./intake.ts";
import type { RegistrationBody } from "./registration.ts";
import type { ItemBody, Order } from "./types.ts";

const SIDE = { buy: "买入", sell: "卖出" } as const;
const ACTION = { open: "开仓", close: "平仓", reprice: "改价", cancel: "撤单" } as const;

/** `#128 7Hq3vKxP`: the nonce, then the short code. */
export const head = (nonce: number, code: string) => `#${nonce} ${code}`;

const utc = (iso: string) => `${iso.replace("T", " ").replace(/Z$/, "")} UTC`;

export function digest(code: string, body: ItemBody, order: Order, parentCode?: string): string {
  const a = body.action;
  return [
    head(body.nonce, code),
    `待批准 · ${body.strategy}`,
    `${ACTION[a.kind]}${parentCode === undefined ? "" : `（原单 ${parentCode}）`} ${SIDE[order.side]} ${order.size} 张 ${order.instrument} @ ${order.price}`,
    `环境 ${body.env} · 子账户 ${body.subaccount}`,
    `有效至 ${utc(body.expires_at)}`,
  ].join("\n");
}

export const confirm = (first: string, holdSeconds: number, restarted: boolean) =>
  `${first}\n${restarted ? "签名机重启，等待期重新开始。" : "已批准。"}${holdSeconds} 秒后下单，可撤销或立即下单。`;

export const BUTTONS = { undo: "撤销批准", now: "立即下单" } as const;
/** The same two buttons on a registration or a key request. */
export const REQUEST_BUTTONS = { undo: "撤销", now: "立即生效" } as const;

const OUTCOME: Record<Exclude<NoticeKind, "digest" | "confirm">, string> = {
  refused: "已拒绝",
  placed: "已下单",
  voided: "已撤销批准，未下单",
  expired: "已过期，未下单",
  withdrawn: "策略已撤回，未下单",
  notPlaced: "未下单",
};

export const outcome = (
  first: string,
  kind: Exclude<NoticeKind, "digest" | "confirm">,
  detail?: string,
) => `${first}\n${OUTCOME[kind]}${detail === undefined ? "" : `：${oneLine(detail)}`}`;

/**
 * Text that may come from an unverified record, as one short line: no line breaks or other
 * control characters, so it cannot be made to look like a message of its own.
 */
export function oneLine(text: string, max = 200): string {
  const flat = text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** A refused record that never passed its checks: no nonce, only the code of a valid id. */
export const refusedRecord = (code: string | null, pos: number, reason: string) =>
  `${code ?? `记录 ${pos}`}\n已拒绝：${oneLine(reason)}`;

export const moreRefused = (n: number) => `前一分钟另有 ${n} 条记录被拒绝，未逐条发送。`;

export const TAP = {
  undone: "已撤销批准",
  placing: "正在下单",
  applying: "正在生效",
  halted: "签名机已停止（收据链不符），不做任何改动",
  nothing: "无效：该单不在等待期内",
} as const;

export const ALERT = (message: string) => `⚠️ 签名机警报：${message}`;

export const wrongSender = (who: string) => `来自未授权的聊天或用户的按键已忽略（${who}）`;

export const started = (env: string, holdSeconds: number) =>
  `签名机已启动（${env}），批准后等待 ${holdSeconds} 秒再下单。`;

const holdLine = (holdSeconds: number) => `已验证。${holdSeconds} 秒后生效，可撤销或立即生效。`;

/** A strategy registration: never any key material, only what identifies it and its limits. */
export function registrationConfirm(
  code: string,
  body: RegistrationBody,
  configCode: string,
  holdSeconds: number,
): string {
  const lines = [
    `${body.action === "enable" ? "启用策略" : "停用策略"} ${code}`,
    `策略 ${body.strategy} · 子账户 ${body.subaccount}`,
  ];
  if (body.action === "enable") {
    lines.push(`配置 ${configCode}`);
    const l = body.limits;
    if (l === undefined) lines.push("限额：无策略限额，仅适用部署规则");
    else {
      if (l.instruments !== undefined) lines.push(`限额 品种前缀 ${l.instruments.join(", ")}`);
      if (l.max_size !== undefined) lines.push(`限额 最大数量 ${l.max_size} 张`);
      if (l.price_band !== undefined) lines.push(`限额 价格带 ${l.price_band}`);
      if (l.max_orders_per_day !== undefined) {
        lines.push(`限额 每日开仓 ${l.max_orders_per_day} 单（UTC）`);
      }
    }
  }
  lines.push(holdLine(holdSeconds));
  return lines.join("\n");
}

export const keyConfirm = (code: string, body: KeyRequestBody, holdSeconds: number) =>
  [
    `交易密钥 ${code}`,
    `策略 ${body.strategy} · 子账户 ${body.subaccount}`,
    holdLine(holdSeconds),
  ].join("\n");

const REQUEST = { applied: "已生效", undone: "已撤销，未生效", refused: "已拒绝" } as const;

export const requestOutcome = (code: string, kind: keyof typeof REQUEST, detail?: string) =>
  `${code}\n${REQUEST[kind]}${detail === undefined ? "" : `：${detail}`}`;
