// Every text a human reads from the signer's Telegram bot, in Chinese, as the engine keeps its
// own in obs/zh.py. Built only from what the signer itself checked, never from item-store text.
import type { NoticeKind } from "./order.ts";
import type { KeyRequestBody } from "./intake.ts";
import type { Decision } from "./registration.ts";
import { shortCode } from "./shortcode.ts";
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
    `环境 ${envName(body.env)} · 子账户 ${body.subaccount}`,
    `有效至 ${utc(body.expires_at)}`,
  ].join("\n");
}

/** A close let through under a close request in effect (#72): already sent, nothing to approve. */
export function letThrough(
  code: string,
  body: ItemBody,
  order: Order,
  parentCode: string | undefined,
  requestCode: string,
): string {
  const lines = digest(code, body, order, parentCode).split("\n");
  lines[1] = `已按平仓请求 ${requestCode} 下单，无需逐笔批准 · ${body.strategy}`;
  return lines.join("\n");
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

/** The environment as the human reads it. */
export const ENV: Record<string, string> = {
  demo: "模拟盘",
  live: "实盘",
  preview: "模拟盘（旧名）",
  release: "实盘（旧名）",
};
const envName = (env: string) => ENV[env] ?? env;

export const started = (holdSeconds: number, passkey = true, egress = true) =>
  `签名机已启动，批准后等待 ${holdSeconds} 秒再下单。` +
  (passkey ? "" : "\n尚未配置通行密钥：所有批准一律拒绝。配置后重启签名机。") +
  (egress ? "" : "\n未配置出口 IP：只收未绑 IP 的交易密钥。");

const holdLine = (holdSeconds: number) => `已验证。${holdSeconds} 秒后生效，可撤销或立即生效。`;

/** A strategy registration: never any key material, only what identifies it and its limits. */
const MODE = { hosted: "托管（代码在服务上运行）", remote: "远程（订单经 MCP 提交）" } as const;

/**
 * A strategy registration: never any key material, only what identifies it and its limits. A
 * version 2 enable shows the mode, the manifest's short code, the code's for hosted, and every
 * limit, all from the manifest the signer hashed itself.
 */
export function registrationConfirm(code: string, d: Decision, holdSeconds: number): string {
  const lines = [
    d.action === "enable" ? `启用策略（${envName(d.env)}）${code}` : `停用策略 ${code}`,
  ];
  if (d.action === "disable") {
    lines.push(`策略 ${d.strategy}`, `策略描述 ${shortCode(d.manifestHash)}`);
  } else {
    const m = d.manifest;
    lines.push(
      `策略 ${d.strategy} · 子账户 ${d.subaccount}（UID ${m.subaccount_uid}）`,
      `模式 ${MODE[m.mode]}`,
      `策略描述 ${shortCode(d.hash)}`,
    );
    if (m.code !== undefined) lines.push(`代码 ${shortCode(m.code.hash)}`);
    const trade = m.keys.filter((k) => k.permission === "trade").map((k) => k.slot);
    lines.push(`交易密钥槽 ${trade.join(", ")}`);
    const l = m.limits;
    lines.push(
      `限额 品种前缀 ${l.instruments.join(", ")}`,
      `限额 单笔最大 ${l.max_size} 张 · 价格带 ${l.price_band}`,
      `限额 每日开仓 ${l.max_orders_per_day} 单（UTC）`,
      `限额 累计持仓 ${l.max_open_contracts} 张 · 累计名义 ${l.max_notional}（币）`,
    );
  }
  lines.push(holdLine(holdSeconds));
  return lines.join("\n");
}

export const keyConfirm = (
  code: string,
  body: Pick<KeyRequestBody, "strategy" | "subaccount">,
  holdSeconds: number,
  slot?: string,
) =>
  [
    `交易密钥 ${code}`,
    `策略 ${body.strategy} · 子账户 ${body.subaccount}${slot === undefined ? "" : ` · 密钥槽 ${slot}`}`,
    holdLine(holdSeconds),
  ].join("\n");

/** One slot of a key binding as the human checks it during the hold. */
export interface BoundSlot {
  slot: string;
  fingerprint: string;
  /** The account OKX reported for the key, and the note the human gave it there. */
  uid: string;
  okxLabel: string;
  /** The key the slot used until now: a fingerprint, "v2" for one entered by key request, or null. */
  replaces: string | null;
  /** Orders at the venue placed with the slot's last key, which this key will manage. */
  orphans?: number;
  /** That last key's fingerprint. */
  oldFingerprint?: string;
}

/**
 * A key binding: the strategy and its subaccount, then each slot with the fingerprint, UID and
 * OKX note the signer itself holds for the key, never key material.
 */
export function bindingConfirm(
  code: string,
  body: { strategy: string; subaccount: string; subaccount_uid: string },
  slots: BoundSlot[],
  holdSeconds: number,
): string {
  const lines = [
    `绑定交易密钥 ${code}`,
    `策略 ${body.strategy} · 子账户 ${body.subaccount}（UID ${body.subaccount_uid}）`,
  ];
  for (const s of slots) {
    const label = s.okxLabel === "" ? "" : ` · OKX 备注 ${oneLine(s.okxLabel, 100)}`;
    const replaces =
      s.replaces === null
        ? ""
        : s.replaces === "v2"
          ? " · 替换原录入的密钥"
          : ` · 替换 ${s.replaces}`;
    lines.push(`密钥槽 ${s.slot}：指纹 ${s.fingerprint} · UID ${s.uid}${label}${replaces}`);
    if ((s.orphans ?? 0) > 0) {
      lines.push(
        `交易所上有 ${s.orphans} 笔订单是用旧密钥 ${s.oldFingerprint ?? ""} 下的，将改用新密钥查询和撤销（OKX 是否允许尚未验证）`,
      );
    }
  }
  lines.push(holdLine(holdSeconds));
  return lines.join("\n");
}

/** A binding ended: the slot waits for a new one. */
export const unbound = (strategy: string, slot: string, fingerprint: string, why: string) =>
  `密钥槽 ${strategy}/${slot} 已解除绑定（指纹 ${fingerprint}），需重新绑定：${oneLine(why)}`;

export const resumeConfirm = (code: string, seen: string, holdSeconds: number) =>
  [`恢复签名机 ${code}`, `解除只减仓状态：${seen}`, holdLine(holdSeconds)].join("\n");

/** A close request in its hold (#72): what it will close, then the hold. */
export const closeConfirm = (
  code: string,
  strategy: string,
  positions: { instrument: string; side: "long" | "short"; contracts: string }[],
  holdSeconds: number,
) =>
  [
    `平仓 ${code}`,
    `${oneLine(strategy, 64)}：生效后一小时内，该策略的平仓单无需逐单批准`,
    ...positions.map(
      (p) =>
        `${oneLine(p.instrument, 64)} ${p.side === "short" ? "空" : "多"} ${oneLine(p.contracts, 40)} 张`,
    ),
    holdLine(holdSeconds),
  ].join("\n");

/** The manifest's numeric limits, as the console names them (apps/web/src/lib/manifest.ts). */
const LIMIT = {
  max_size: "单笔最大张数",
  price_band: "限价偏离标记价上限",
  max_orders_per_day: "每日新开单数",
  max_open_contracts: "最大持仓张数",
  max_notional: "最大持仓币量",
} as const;

/** A raise of a limit in its hold (#72): from what, to what, then the hold. */
export const limitConfirm = (
  code: string,
  strategy: string,
  limit: keyof typeof LIMIT,
  from: string,
  to: string,
  holdSeconds: number,
) =>
  [
    `调高限额 ${code}`,
    `${oneLine(strategy, 64)}：${LIMIT[limit]} ${oneLine(from, 40)} → ${oneLine(to, 40)}`,
    "只影响新开仓；不超过已批准清单的值",
    holdLine(holdSeconds),
  ].join("\n");

/** A limit set lower, or to no more than in force, applied at once (#72). */
export const limitLowered = (
  code: string,
  strategy: string,
  limit: keyof typeof LIMIT,
  to: string,
) => `${code}\n${oneLine(strategy, 64)}：${LIMIT[limit]} 已调为 ${oneLine(to, 40)}，只影响新开仓`;

/** A close request in effect ended: the strategy is flat, or its hour passed. */
const ENDED = { flat: "已无持仓", hour: "已满一小时", stopped: "策略已停用或版本已变" } as const;

export const closeEnded = (code: string, why: keyof typeof ENDED) =>
  `${code}\n平仓请求已结束：${ENDED[why]}`;

const REQUEST = { applied: "已生效", undone: "已撤销，未生效", refused: "已拒绝" } as const;

/**
 * A close request undone at the signer. The supervisor holds it on its own clock and may have
 * paused the strategy and started closing already; the signer cannot undo that, only its own
 * letting through, so the human is told so rather than that nothing happened.
 */
export const closeUndone = (code: string, where: string) =>
  `${code}\n已撤销（${where}）：签名机不再放行平仓单。若引擎已暂停开仓并开始平仓，平仓单逐单等待批准，见控制台`;

export const requestOutcome = (code: string, kind: keyof typeof REQUEST, detail?: string) =>
  `${code}\n${REQUEST[kind]}${detail === undefined ? "" : `：${detail}`}`;

const LIBRARY = { stored: "已加入密钥库", removed: "已从密钥库移除" } as const;

/**
 * A key library add or remove that took effect. Only what OKX reported and the signer checked:
 * the fingerprint, the account and the key's OKX note, never key material.
 */
export const libraryOutcome = (
  code: string,
  fingerprint: string,
  kind: keyof typeof LIBRARY,
  reported: { uid: string; okx_label: string } | null,
) =>
  [
    `交易密钥 ${code}`,
    `指纹 ${fingerprint}` +
      (reported === null
        ? ""
        : ` · UID ${reported.uid}` +
          (reported.okx_label === "" ? "" : ` · OKX 备注 ${oneLine(reported.okx_label, 100)}`)),
    LIBRARY[kind],
  ].join("\n");
