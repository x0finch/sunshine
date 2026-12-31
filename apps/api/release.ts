// What a release writes to the database besides the migrations, in the one place the Release
// workflow, the tests and the drills all take it from. `node release.ts before|after` prints it, for
// the engine's credential in ENGINE_TOKEN; of that only its hash is ever written or printed.
//
// Before the Worker is deployed: what the Worker before Better Auth kept is carried over, and the
// engine's credential is written where there is none yet, so that should the deploy fail, the engine
// that runs is heard as before. After it is deployed: the credential becomes the one the release was
// given, the sessions given for another end, what the Worker of then did in the meantime is carried
// over once more, and it is written down that this Worker has taken over.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const carried = (): string =>
  readFileSync(join(import.meta.dirname, "carried/from-before-better-auth.sql"), "utf8")
    .replace(/^\s*--.*$/gm, "")
    .trim();
/** A credential as Better Auth keeps one: its SHA-256 in base64url. */
const hashOf = (credential: string): string =>
  createHash("sha256").update(credential).digest("base64url");

export function before(engineToken: string, now = Date.now()): string {
  const key = hashOf(engineToken);
  return `${carried()}
INSERT OR IGNORE INTO apikey (id, name, key, referenceId, createdAt, updatedAt)
VALUES ('engine', 'engine', '${key}', 'engine', ${now}, ${now});`;
}

export function after(engineToken: string, now = Date.now()): string {
  const key = hashOf(engineToken);
  // The engine's sessions and credential first, then the rest: the statements go to D1 together.
  return `DELETE FROM session
WHERE userId = 'engine' AND NOT EXISTS (SELECT 1 FROM apikey WHERE id = 'engine' AND key = '${key}');
UPDATE apikey SET key = '${key}', updatedAt = ${now} WHERE id = 'engine' AND key != '${key}';
${carried()}
INSERT OR IGNORE INTO handovers (id, at) VALUES ('better-auth', ${now});`;
}

/** The statements of what one of them gives, one by one, for where they are sent one by one. */
export const statements = (text: string): string[] =>
  text
    .split(/;\s*\n(?=CREATE|INSERT|DELETE|ALTER|UPDATE|DROP|WITH|PRAGMA|\s*$)/)
    .filter((s) => s.trim());

if (import.meta.main) {
  const [when] = process.argv.slice(2);
  const token = process.env.ENGINE_TOKEN ?? "";
  if (token.length < 32 || (when !== "before" && when !== "after"))
    throw new Error("usage: ENGINE_TOKEN=… node release.ts before|after");
  process.stdout.write(when === "before" ? before(token) : after(token));
}
