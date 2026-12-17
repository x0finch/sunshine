// Every text a human reads from the signer's Telegram bot, in Chinese, as the engine keeps its
// own in obs/zh.py. Built only from what the signer itself checked, never from item-store text.
import type { NoticeKind } from "./order.ts";
import type { Decision } from "./registration.ts";
import type { ItemBody, Order } from "./types.ts";

const SIDE = { buy: "买入", sell: "卖出" } as const;

/** `#128 7Hq3vKxP`: the order's number, then the short code. */
// People count orders from 1; the nonce starts at 0. The console prints the same number.
export const head = (nonce: number, code: string) => `#${nonce + 1} ${code}`;

/**
 * What a strategy sent, in one sentence, as it waits for the human's approval: e.g.
 * `example-001 卖出 BTC-USD-261225-100000-C 3 张，价格 0.0215（实盘 · #128 7Hq3vKxP · 待批准）`,
 * then, when the console's URL is configured, a line with the link to its approval page.
 */
export function digest(
  code: string,
  body: ItemBody,
  order: Order,
  parentCode?: string,
  approveLink?: string,
): string {
  const a = body.action;
  const what =
    a.kind === "reprice"
      ? `改价 ${order.instrument} ${SIDE[order.side]}单至 ${order.price}，原单 ${parentCode ?? ""}`
      : `${a.kind === "close" ? "平仓，" : ""}${SIDE[order.side]} ${order.instrument} ${order.size} 张，价格 ${order.price}`;
  const sentence = `${body.strategy} ${what}（${envName(body.env)} · ${head(body.nonce, code)} · 待批准）`;
  return approveLink === undefined ? sentence : `${sentence}\n在控制台批准：${approveLink}`;
}

export const confirm = (first: string, holdSeconds: number, restarted: boolean) =>
  `${first}\n${restarted ? "签名机重启，等待期重新开始。" : "已批准。"}${holdSeconds} 秒后下单，可撤销或立即下单。`;

export const BUTTONS = { undo: "撤销批准", now: "立即下单" } as const;
/** The same two buttons on a registration or a resume. */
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

/** The environment as the human reads it. */
export const ENV: Record<string, string> = {
  demo: "模拟盘",
  live: "实盘",
};
const envName = (env: string) => ENV[env] ?? env;

export const started = (holdSeconds: number, passkey = true, egress = true) =>
  `签名机已启动，批准后等待 ${holdSeconds} 秒再下单。` +
  (passkey ? "" : "\n尚未配置通行密钥：所有批准一律拒绝。配置后重启签名机。") +
  (egress ? "" : "\n未配置出口 IP：只收未绑 IP 的交易密钥。");

const holdLine = (holdSeconds: number) => `${holdSeconds} 秒后生效，可撤销或立即生效`;

/**
 * A strategy registration in one sentence: never any key material, only what the signer itself
 * checked: the trade key's fingerprint and the uid, and the hosts the approved code may reach
 * besides the venue. The request's own code ties it to the
 * outcome message that follows.
 */
export function registrationConfirm(code: string, d: Decision, holdSeconds: number): string {
  if (d.action === "disable") {
    return `停用 ${d.strategy}（${code}），${holdLine(holdSeconds)}。`;
  }
  const kind = d.manifest.code === undefined ? "远程策略，" : "";
  const hosts = d.manifest.code?.hosts ?? [];
  const reach = hosts.length === 0 ? "" : `代码可向 ${hosts.join("、")} 发送数据，`;
  return `启用 ${d.strategy}（${envName(d.env)}）：${kind}${reach}交易密钥 ${d.tradeKey.slice(0, 12)}，子账户 UID ${d.uid}（${code}），${holdLine(holdSeconds)}。`;
}

export const resumeConfirm = (code: string, seen: string, holdSeconds: number) =>
  `恢复签名机，解除只减仓（${oneLine(seen)} · ${code}），${holdLine(holdSeconds)}。`;

const REQUEST = { applied: "已生效", undone: "已撤销，未生效", refused: "已拒绝" } as const;

export const requestOutcome = (code: string, kind: keyof typeof REQUEST, detail?: string) =>
  `${code} ${REQUEST[kind]}${detail === undefined ? "" : `：${oneLine(detail)}`}`;

const LIBRARY = { stored: "已加入密钥库", removed: "已从密钥库移除" } as const;

/**
 * A key library add or remove that took effect, in one sentence. Only what OKX reported and the
 * signer checked: the fingerprint, the account and the key's OKX note, never key material.
 */
export const libraryOutcome = (
  code: string,
  fingerprint: string,
  kind: keyof typeof LIBRARY,
  reported: { uid: string; okx_label: string } | null,
) => {
  const about =
    reported === null
      ? ""
      : `，UID ${reported.uid}` +
        (reported.okx_label === "" ? "" : `，OKX 备注 ${oneLine(reported.okx_label, 100)}`);
  return `交易密钥 ${fingerprint}（${code}${about}）${LIBRARY[kind]}。`;
};
