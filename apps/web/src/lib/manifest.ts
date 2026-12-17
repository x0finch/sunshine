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

/** A strategy with code runs on the service; one without sends its orders from elsewhere. */
export const hosted = (m: Manifest): boolean => m.code !== undefined;

export const MODE = { hosted: "托管", remote: "远程" } as const;

export const modeOf = (m: Manifest): string => (hosted(m) ? MODE.hosted : MODE.remote);

export const ACCESS = { trade: "交易", read: "只读" } as const;

/** The hosts the code reaches besides the venue, holding the strategy's read-only key. */
export const hostsOf = (m: Manifest): string[] => m.code?.hosts ?? [];

export interface Change {
  label: string;
  before: string;
  after: string;
}

const NONE = "无";

/** Every field that differs from the approved version, in the order the page shows them. */
export function manifestChanges(next: Manifest, approved: Manifest): Change[] {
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
  return out;
}
