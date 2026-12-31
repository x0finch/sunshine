// What a release writes to the database besides the migrations: the engine's credential. In the one
// place the Release workflow, the tests and the drills all take it from. `node release.ts
// before|after` prints it for the credential in ENGINE_TOKEN, of which only its hash is ever written
// or printed.
//
// Before the Worker is deployed the credential is written only where there is none yet: should the
// deploy fail, the engine that runs is heard as before. Once it is deployed the credential becomes
// the one the release was given, and the sessions given for another end.
import { createHash } from "node:crypto";
import { engineCredential } from "../../packages/shared/src/credential.ts";

/** The credential the engine shows for this ENGINE_TOKEN, as Better Auth keeps one: its SHA-256 in
 * base64url. */
const hashOf = (token: string): string =>
  createHash("sha256").update(engineCredential(token)).digest("base64url");

export function before(engineToken: string, now = Date.now()): string {
  const key = hashOf(engineToken);
  return `INSERT OR IGNORE INTO apikey (id, name, key, referenceId, createdAt, updatedAt)
VALUES ('engine', 'engine', '${key}', 'engine', ${now}, ${now});`;
}

export function after(engineToken: string, now = Date.now()): string {
  const key = hashOf(engineToken);
  return `DELETE FROM session
WHERE userId = 'engine' AND NOT EXISTS (SELECT 1 FROM apikey WHERE id = 'engine' AND key = '${key}');
UPDATE apikey SET key = '${key}', updatedAt = ${now} WHERE id = 'engine' AND key != '${key}';`;
}

/** The statements of a text of SQL, one by one, for where they are sent one by one. */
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
