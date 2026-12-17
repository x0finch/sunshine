// A strategy manifest as a human reads it: its name, title, description and code, and what
// changed since the version approved before. Format: contracts/schemas/manifest.schema.json.
import { z } from "zod";
import { shortCode } from "./short-code";

const hash = z.string().regex(/^[0-9a-f]{64}$/);

// As the contract has it: a name the egress proxy would take, never an address or a pattern.
const host = z
  .string()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/);
const hosts = z
  .array(host)
  .min(1)
  .max(8)
  .refine((h) => new Set(h).size === h.length);

// Strict on purpose: the passkey signs the hash of every field, so a field this page does not
// know, and so would not show, must stop the review.
const manifest = z.strictObject({
  version: z.literal(2),
  type: z.literal("strategy_manifest"),
  id: z.string().min(1),
  title: z.string(),
  description: z.string(),
  code: z.strictObject({ hash, entry: z.string(), hosts: hosts.optional() }).optional(),
});

export type Manifest = z.infer<typeof manifest>;

/** Null when the record is not a manifest this page can show in full, such as a retired one. */
export function readManifest(body: unknown): Manifest | null {
  const r = manifest.safeParse(body);
  return r.success ? r.data : null;
}

const secs = (min: number) => z.number().int().min(min).max(86_400);

// A data source's manifest (contracts/schemas/source_manifest.schema.json), read as strictly
// as the contract: a page that takes what the supervisor refuses would have a human sign it.
const sourceManifest = z.strictObject({
  version: z.literal(1),
  type: z.literal("source_manifest"),
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/),
  title: z.string().min(1).max(120),
  description: z.string().max(4000),
  code: z.strictObject({
    hash,
    entry: z
      .string()
      .max(128)
      .regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*:[A-Za-z_][A-Za-z0-9_]*$/),
    hosts: hosts.optional(),
  }),
  read_key: z.boolean().optional(),
  run: z
    .strictObject({ every_secs: secs(60).optional(), max_age_secs: secs(10).optional() })
    .refine((r) => r.every_secs !== undefined || r.max_age_secs !== undefined),
});

export type SourceManifest = z.infer<typeof sourceManifest>;

/** Null when the record is not a data source's manifest this page can show in full. */
export function readSourceManifest(body: unknown): SourceManifest | null {
  const r = sourceManifest.safeParse(body);
  return r.success ? r.data : null;
}

/** A manifest a review page can show: a strategy's, or a data source's. */
export type AnyManifest = Manifest | SourceManifest;

export const isSource = (m: AnyManifest): m is SourceManifest => m.type === "source_manifest";

/** Null when the record is neither manifest in full, such as a retired one. */
export const readAnyManifest = (body: unknown): AnyManifest | null =>
  readManifest(body) ?? readSourceManifest(body);

/** What the thing a manifest describes is called on every page. */
export const KIND = { strategy: "策略", source: "数据源" } as const;

export const kindOf = (m: AnyManifest): string => (isSource(m) ? KIND.source : KIND.strategy);

/** A strategy with code runs on the service; one without sends its orders from elsewhere. */
export const hosted = (m: AnyManifest): boolean => m.code !== undefined;

export const MODE = { hosted: "托管", remote: "远程", source: KIND.source } as const;

export const modeOf = (m: AnyManifest): string =>
  isSource(m) ? MODE.source : hosted(m) ? MODE.hosted : MODE.remote;

export const ACCESS = { trade: "交易", read: "只读" } as const;

/** The hosts the code reaches besides the venue. */
export const hostsOf = (m: AnyManifest): string[] => m.code?.hosts ?? [];

/** Seconds as the largest unit that divides them: "5 分钟", "2 小时", "90 秒". */
const span = (secs: number): string =>
  secs % 3600 === 0 ? `${secs / 3600} 小时` : secs % 60 === 0 ? `${secs / 60} 分钟` : `${secs} 秒`;

/** When a data source reads, as its manifest's `run` says: on a schedule, when looked at, or both. */
export function scheduleLines(run: SourceManifest["run"]): string[] {
  return [
    ...(run.every_secs === undefined ? [] : [`每 ${span(run.every_secs)}读一次`]),
    ...(run.max_age_secs === undefined ? [] : [`打开时超过 ${run.max_age_secs} 秒就重读`]),
  ];
}

export const scheduleText = (run: SourceManifest["run"]): string => scheduleLines(run).join("，");

/** Whether a data source is handed a read-only key, which its enable then names. */
export const holdsReadKey = (m: AnyManifest): boolean => (isSource(m) ? m.read_key === true : true);

/**
 * What the hosts a version declares mean for the human approving it: code that holds a read-only
 * key can send what it reads there.
 */
export const hostsHeading = (holdsKey: boolean): string =>
  holdsKey ? "这版代码持有只读密钥，除 OKX 外还能把数据发到" : "这版代码除 OKX 外还能把数据发到";

export const READ_KEY_WORD = { held: "持有只读密钥", none: "不持有密钥" } as const;

export const readKeyWord = (m: SourceManifest): string =>
  m.read_key === true ? READ_KEY_WORD.held : READ_KEY_WORD.none;

export interface Change {
  label: string;
  before: string;
  after: string;
}

const NONE = "无";

/** Every field that differs from the approved version, in the order the page shows them. */
export function manifestChanges(next: AnyManifest, approved: AnyManifest): Change[] {
  const out: Change[] = [];
  const add = (label: string, before: string, after: string) => {
    if (before !== after) out.push({ label, before, after });
  };
  add("标题", approved.title, next.title);
  add("说明", approved.description, next.description);
  add("模式", modeOf(approved), modeOf(next));
  add(
    "策略代码",
    approved.code ? shortCode(approved.code.hash) : NONE,
    next.code ? shortCode(next.code.hash) : NONE,
  );
  add("代码入口", approved.code?.entry ?? NONE, next.code?.entry ?? NONE);
  add("可发送数据到", hostsOf(approved).join("、") || NONE, hostsOf(next).join("、") || NONE);
  if (isSource(next) || isSource(approved)) {
    add(
      "读取",
      isSource(approved) ? scheduleText(approved.run) : NONE,
      isSource(next) ? scheduleText(next.run) : NONE,
    );
    add(
      "密钥",
      isSource(approved) ? readKeyWord(approved) : NONE,
      isSource(next) ? readKeyWord(next) : NONE,
    );
  }
  return out;
}
