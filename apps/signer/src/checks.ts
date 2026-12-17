// What the signing machine requires of an item before it is even offered for approval: who
// sent it and what it continues. Whether a close fits the position the venue holds is checked
// against the venue itself (signer.ts).
import type { KeyObject } from "node:crypto";
import { verify } from "./codec.ts";
import type { Sealed } from "./codec.ts";
import { errors, isItem } from "./schema.ts";
import type { Env, ItemBody } from "./types.ts";
import { envName } from "./zh.ts";

export interface Registration {
  /** Registered with the human's passkey-signed enable; the item store's word is not enough. */
  publicKey: KeyObject;
  /** From the signer's own storage. */
  nextNonce: number;
  /** The environment the human enabled it for: its items must name it. */
  env: Env;
}

export interface Parent {
  strategy: string;
  /** Whether a human approved it. */
  approved: boolean;
  /** Still able to take a reprice or cancel: a live order at the venue. */
  live: boolean;
  /** Still waiting for a human's approval: a cancel withdraws it. */
  waiting: boolean;
}

export interface CheckContext {
  now: Date;
  registration(strategy: string): Registration | undefined;
  parent(id: string): Parent | undefined;
  /** The item that used this request id of the strategy, from the signer's own storage. */
  requestUsedBy(strategy: string, requestId: string): string | undefined;
}

/**
 * `spent`: the item's signature verified and its nonce was the expected one, so the nonce is
 * used up whatever later check refused it; the strategy has moved on to the next one too.
 */
export type CheckResult =
  | { ok: true; item: Sealed<ItemBody> }
  | { ok: false; reason: string; spent: boolean };

const reject = (reason: string): CheckResult => ({ ok: false, reason, spent: false });
const spend = (reason: string): CheckResult => ({ ok: false, reason, spent: true });

export const RETIRED = "第 1、2 版已停用：订单须为第 3 版";

export function checkItem(raw: unknown, ctx: CheckContext): CheckResult {
  const version = (raw as { body?: { version?: unknown } } | null)?.body?.version;
  if (version === 1 || version === 2) return reject(RETIRED);
  if (!isItem(raw)) return reject(`格式不对：${errors(isItem)}`);
  const item = raw;
  const body = item.body;
  const reg = ctx.registration(body.strategy);
  if (reg === undefined) return reject(`策略 ${body.strategy} 未启用`);
  if (!verify(item, reg.publicKey)) return reject("签名或编号不对");
  if (body.nonce !== reg.nextNonce) return reject(`序号是 ${body.nonce}，应为 ${reg.nextNonce}`);
  // From here on the nonce is spent: the strategy signed it and has moved past it.
  const first = ctx.requestUsedBy(body.strategy, body.request_id);
  if (first !== undefined && first !== item.id) {
    return spend(`请求编号 ${body.request_id} 已被订单 ${first} 用过`);
  }
  if (body.env !== reg.env) {
    return spend(`订单是${envName(body.env)}的，${body.strategy} 启用的是${envName(reg.env)}`);
  }
  if (Date.parse(body.expires_at) <= ctx.now.getTime()) return spend("已过期");
  const action = body.action;
  if (action.kind === "open" || action.kind === "close") return { ok: true, item };
  const parent = ctx.parent(action.parent);
  if (parent === undefined) return spend(`找不到原单 ${action.parent}`);
  if (parent.strategy !== body.strategy) return spend("原单属于另一个策略");
  // A cancel withdraws an item that still waits for approval.
  if (action.kind === "cancel" && parent.waiting) return { ok: true, item };
  if (!parent.approved) return spend("原单从未获批准");
  if (!parent.live) return spend("原单在交易所没有挂单");
  return { ok: true, item };
}

/** Compares two schema-valid decimal strings without floating point. */
export function compareDecimal(a: string, b: string): number {
  const [ai = "", af = ""] = a.split(".");
  const [bi = "", bf = ""] = b.split(".");
  if (ai.length !== bi.length) return ai.length < bi.length ? -1 : 1;
  const width = Math.max(af.length, bf.length);
  const x = ai + af.padEnd(width, "0");
  const y = bi + bf.padEnd(width, "0");
  return x === y ? 0 : x < y ? -1 : 1;
}
