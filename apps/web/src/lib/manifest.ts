// A strategy manifest as a human reads it: every field in plain words, and what changed since
// the version approved before. Format: contracts/schemas/manifest.schema.json.
import { z } from "zod";
import { shortCode } from "./short-code";

const hash = z.string().regex(/^[0-9a-f]{64}$/);

const limits = z.strictObject({
  instruments: z.array(z.string()).min(1),
  max_size: z.string(),
  price_band: z.string(),
  max_orders_per_day: z.number().int(),
  max_open_contracts: z.string(),
  max_notional: z.string(),
});

// Strict on purpose: the passkey signs the hash of every field, so a field this page does not
// know, and so would not show, must stop the review.
const manifest = z.strictObject({
  version: z.literal(1),
  type: z.literal("strategy_manifest"),
  id: z.string().min(1),
  title: z.string(),
  description: z.string(),
  mode: z.enum(["hosted", "remote"]),
  subaccount: z.string().min(1),
  subaccount_uid: z.string().regex(/^[0-9]{1,32}$/),
  code: z.strictObject({ hash, entry: z.string() }).optional(),
  settings_hash: hash.optional(),
  risk: z.strictObject({ name: z.string(), hash }),
  keys: z.array(
    z.strictObject({ slot: z.string(), venue: z.string(), permission: z.enum(["trade", "read"]) }),
  ),
  limits,
  hosts: z.array(z.string()),
  previous: hash.nullable(),
});

export type Manifest = z.infer<typeof manifest>;
export type Limits = z.infer<typeof limits>;
export type KeySlot = Manifest["keys"][number];

/** Null when the record is not a manifest this page can show in full. */
export function readManifest(body: unknown): Manifest | null {
  const r = manifest.safeParse(body);
  if (!r.success) return null;
  const hosted = r.data.mode === "hosted";
  if (hosted !== (r.data.code !== undefined) || hosted !== (r.data.settings_hash !== undefined))
    return null;
  return r.data;
}

export const MODE: Record<Manifest["mode"], string> = { hosted: "托管", remote: "远程" };

export const HOLDER: Record<KeySlot["permission"], string> = {
  trade: "签名机",
  read: "引擎",
};

export const ACCESS: Record<KeySlot["permission"], string> = {
  trade: "交易",
  read: "只读",
};

export interface SlotLine {
  slot: string;
  permission: KeySlot["permission"];
  venue: string;
  access: string;
  holder: string;
}

export function slotLines(m: Manifest): SlotLine[] {
  return m.keys.map((k) => ({
    slot: k.slot,
    permission: k.permission,
    venue: k.venue.toUpperCase(),
    access: ACCESS[k.permission],
    holder: HOLDER[k.permission],
  }));
}

/** `0.05` as `5%`, without the noise binary fractions add. */
export function percent(fraction: string): string {
  const n = Number(fraction);
  return Number.isFinite(n) ? `${Number((n * 100).toFixed(8))}%` : fraction;
}

// What each limit means in full is in docs/v2-setup.md; the page shows label and value only.
const LIMIT_LABEL: Record<keyof Limits, string> = {
  instruments: "可交易品种",
  max_size: "单笔最大张数",
  price_band: "限价偏离标记价上限",
  max_orders_per_day: "每日新开单数",
  max_open_contracts: "最大持仓张数",
  max_notional: "最大持仓币量",
};

const contracts = (v: string) => `${v} 张`;

const LIMIT_VALUE: { [K in keyof Limits]: (v: Limits[K]) => string } = {
  // A name prefix, written the way a shell pattern is.
  instruments: (v) => (v.length === 0 ? "无" : v.map((p) => `${p}*`).join(", ")),
  max_size: contracts,
  price_band: percent,
  max_orders_per_day: (v) => `${v} 单`,
  max_open_contracts: contracts,
  max_notional: String,
};

export interface LimitLine {
  field: keyof Limits;
  label: string;
  value: string;
}

const limitLine = <K extends keyof Limits>(field: K, l: Limits): LimitLine => ({
  field,
  label: LIMIT_LABEL[field],
  value: LIMIT_VALUE[field](l[field]),
});

export function limitLines(l: Limits): LimitLine[] {
  return (Object.keys(LIMIT_LABEL) as (keyof Limits)[]).map((field) => limitLine(field, l));
}

export interface Change {
  label: string;
  before: string;
  after: string;
  /** For a limit: whether the new value lets the strategy do more. */
  note?: "looser" | "tighter";
}

function direction(before: string | number, after: string | number): Change["note"] {
  const [a, b] = [Number(before), Number(after)];
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return undefined;
  return b > a ? "looser" : "tighter";
}

const NONE = "无";
const list = (items: string[]) => (items.length === 0 ? NONE : items.join(", "));
const slotText = (k: KeySlot) => `${k.slot} (${k.venue.toUpperCase()} · ${ACCESS[k.permission]})`;

/** Every field that differs from the approved version, in the order the page shows them. */
export function manifestChanges(next: Manifest, approved: Manifest): Change[] {
  const out: Change[] = [];
  const add = (label: string, before: string, after: string, note?: Change["note"]) => {
    if (before !== after) out.push({ label, before, after, ...(note ? { note } : {}) });
  };
  add("标题", approved.title, next.title);
  add("说明", approved.description, next.description);
  add("模式", MODE[approved.mode], MODE[next.mode]);
  add("子账户", approved.subaccount, next.subaccount);
  add("子账户 UID", approved.subaccount_uid, next.subaccount_uid);
  add(
    "策略代码",
    approved.code ? shortCode(approved.code.hash) : NONE,
    next.code ? shortCode(next.code.hash) : NONE,
  );
  add("代码入口", approved.code?.entry ?? NONE, next.code?.entry ?? NONE);
  add(
    "参数",
    approved.settings_hash ? shortCode(approved.settings_hash) : NONE,
    next.settings_hash ? shortCode(next.settings_hash) : NONE,
  );
  add(
    "风控文件",
    `${approved.risk.name} ${shortCode(approved.risk.hash)}`,
    `${next.risk.name} ${shortCode(next.risk.hash)}`,
  );
  add("密钥", list(approved.keys.map(slotText)), list(next.keys.map(slotText)));
  for (const field of Object.keys(LIMIT_LABEL) as (keyof Limits)[]) {
    const [a, b] = [limitLine(field, approved.limits), limitLine(field, next.limits)];
    const note =
      field === "instruments" ? undefined : direction(approved.limits[field], next.limits[field]);
    add(a.label, a.value, b.value, note);
  }
  add("可访问的网站", list(approved.hosts), list(next.hosts));
  return out;
}
