// Keeps what the owner set up on a stack that runs away from the drills, so that the next one starts
// with it: `bun run --filter @sunshine/e2e keep`, once he has set it up and added a trade key. It is
// written to the file the stack was started with, which is his.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { running, type Kept } from "./kept.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url).href);
const at = running();
if (at.kept === null) throw new Error("the stack was started without a file to keep it in");
function d1(sql: string): Record<string, string>[] {
  const wrangler = join(ROOT, "apps/api/node_modules/.bin/wrangler");
  const kept = ["--local", "--persist-to", join(at.dir, "d1"), "--json", "--command", sql];
  const out = execFileSync(wrangler, ["d1", "execute", "sunshine", ...kept], {
    cwd: join(ROOT, "apps/api"),
    encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  });
  return (JSON.parse(out) as { results: Record<string, string>[] }[])[0]!.results;
}

// The first passkey is the one the signer made at the setup; any after it is the seed's.
const [first] = d1("SELECT credentialID id, publicKey FROM passkey ORDER BY createdAt LIMIT 1");
if (!first) throw new Error("nobody has set it up yet");
// As the engine knows it, which was told so after the setup.
const known = JSON.parse(readFileSync(join(at.dir, "owner-keys.json"), "utf8")) as {
  credentialId: string;
  spki: string;
}[];
const spki = known.find((k) => k.credentialId === first.id)?.spki;
if (spki === undefined) throw new Error("the engine was not told the owner's key yet");
// Kept in base64url, as it always was; Better Auth keeps it in base64.
const publicKey = Buffer.from(first.publicKey!, "base64").toString("base64url");
const passkey = { id: first.id!, publicKey, spki };
const [locked] = d1(
  `SELECT l.id, l.credential, l.iv, l.data, r.data ->> '$.name' name FROM locked_keys l
     JOIN records r ON r.kind = 'key' AND r.id = l.id WHERE l.credential = '${passkey.id}' LIMIT 1`,
);
const kept: Kept = {
  host: at.host,
  passkey,
  trade: locked
    ? {
        id: locked.id!,
        name: locked.name!,
        locked: { credential: locked.credential!, iv: locked.iv!, data: locked.data! },
      }
    : null,
};
writeFileSync(at.kept, `${JSON.stringify(kept, null, 2)}\n`);
console.log(
  `kept for ${kept.host}: the passkey${kept.trade ? " and the trade key" : ""}, in ${at.kept}`,
);
