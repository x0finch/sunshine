// What the signing machine requires of an item before it is even offered for approval. Limits
// on price and size are the signer's rules (rules.ts); these checks are about who sent it.
import type { KeyObject } from "node:crypto";
import { verify } from "./codec.ts";
import type { Sealed } from "./codec.ts";
import { errors, isItem } from "./schema.ts";
import type { Env, ItemBody } from "./types.ts";

export interface Registration {
  /** Registered with the human's go-live approval; the item store's word is not enough. */
  publicKey: KeyObject;
  subaccount: string;
  /** From the signer's own storage. */
  nextNonce: number;
}

export interface Parent {
  strategy: string;
  /** Whether a human approved it (or an approved widening covered it). */
  approved: boolean;
  /** Still able to take a reprice or cancel: a live order at the venue. */
  live: boolean;
  /** Filled size of the parent, the most a close may take back. */
  filled: string;
  side: "buy" | "sell";
}

export interface CheckContext {
  env: Env;
  now: Date;
  registration(strategy: string): Registration | undefined;
  parent(id: string): Parent | undefined;
}

export type CheckResult = { ok: true; item: Sealed<ItemBody> } | { ok: false; reason: string };

const reject = (reason: string): CheckResult => ({ ok: false, reason });

export function checkItem(raw: unknown, ctx: CheckContext): CheckResult {
  if (!isItem(raw)) return reject(`schema: ${errors(isItem)}`);
  const item = raw;
  const body = item.body;
  const reg = ctx.registration(body.strategy);
  if (reg === undefined) return reject(`strategy ${body.strategy} is not registered`);
  if (!verify(item, reg.publicKey)) return reject("signature or id does not match");
  if (body.env !== ctx.env) return reject(`item is for ${body.env}, this signer is ${ctx.env}`);
  if (body.subaccount !== reg.subaccount) {
    return reject(`subaccount ${body.subaccount} is not ${body.strategy}'s`);
  }
  if (body.nonce !== reg.nextNonce) return reject(`nonce ${body.nonce}, expected ${reg.nextNonce}`);
  if (Date.parse(body.expires_at) <= ctx.now.getTime()) return reject("expired");
  const action = body.action;
  if (action.kind === "open") return { ok: true, item };
  const parent = ctx.parent(action.parent);
  if (parent === undefined) return reject(`parent ${action.parent} is unknown`);
  if (parent.strategy !== body.strategy) return reject("parent belongs to another strategy");
  if (!parent.approved) return reject("parent was never approved");
  if ((action.kind === "reprice" || action.kind === "cancel") && !parent.live) {
    return reject("parent has no live order");
  }
  if (action.kind === "close") {
    if (action.order.side === parent.side) return reject("a close must trade against its parent");
    if (compareDecimal(action.order.size, parent.filled) > 0) {
      return reject(`close size ${action.order.size} exceeds filled ${parent.filled}`);
    }
  }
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
