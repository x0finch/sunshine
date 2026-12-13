// A strategy manifest as a human reads it: its name, title, description and code, and what
// changed since the version approved before. Format: contracts/schemas/manifest.schema.json.
import { z } from "zod";
import { shortCode } from "./short-code";

const hash = z.string().regex(/^[0-9a-f]{64}$/);

// Strict on purpose: the passkey signs the hash of every field, so a field this page does not
// know, and so would not show, must stop the review.
const manifest = z.strictObject({
  version: z.literal(2),
  type: z.literal("strategy_manifest"),
  id: z.string().min(1),
  title: z.string(),
  description: z.string(),
  code: z.strictObject({ hash, entry: z.string() }).optional(),
});

export type Manifest = z.infer<typeof manifest>;

/** Null when the record is not a manifest this page can show in full, such as a retired one. */
export function readManifest(body: unknown): Manifest | null {
  const r = manifest.safeParse(body);
  return r.success ? r.data : null;
}

/** A strategy with code runs on the service; one without sends its orders from elsewhere. */
export const hosted = (m: Manifest): boolean => m.code !== undefined;

export const MODE = { hosted: "托管", remote: "远程" } as const;

export const modeOf = (m: Manifest): string => (hosted(m) ? MODE.hosted : MODE.remote);

export const ACCESS = { trade: "交易", read: "只读" } as const;

/** `0.05` as `5%`, without the noise binary fractions add. */
export function percent(fraction: string): string {
  const n = Number(fraction);
  return Number.isFinite(n) ? `${Number((n * 100).toFixed(8))}%` : fraction;
}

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
  return out;
}
