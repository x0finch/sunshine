// One-time links to register a passkey (`/enroll#<token>`). The human makes the token on their
// own computer (`ops/enroll/sunshine-enroll.sh`); the workflow Enroll stores only its SHA-256,
// for one allowed email, valid for 30 minutes. The console reads a link and redeems it, and
// cannot make one.
import { createHash } from "node:crypto";
import { mainPool } from "./db.ts";

/** What the person is told for every link that cannot be used, whatever the reason. */
export const LINK_INVALID = "这个链接已失效，请重新生成";

const TOKEN = /^[0-9a-f]{64}$/;

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

/** The email a link is for, while it is unused and unexpired; it is not used up by this. */
export async function linkEmail(token: unknown): Promise<string | null> {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  const { rows } = await mainPool().query<{ email: string }>(
    "SELECT email FROM web.enrollments WHERE hash = $1 AND used_at IS NULL AND expires_at > now()",
    [tokenHash(token)],
  );
  return rows[0]?.email ?? null;
}

/** Uses a link up and gives its email; null when it was used, expired or never made. */
export async function redeemLink(token: unknown): Promise<string | null> {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  // One statement, so two redemptions of the same link cannot both succeed.
  const { rows } = await mainPool().query<{ email: string }>(
    "UPDATE web.enrollments SET used_at = now() " +
      "WHERE hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING email",
    [tokenHash(token)],
  );
  return rows[0]?.email ?? null;
}
