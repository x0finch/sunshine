// Writes types.d.ts beside each example, as check_package gives it to an agent.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Manifest } from "@sunshine/strategy/package";
import { typesOf } from "@sunshine/strategy/permissions";

const at = fileURLToPath(new URL("../packages/", import.meta.url));
for (const { name } of readdirSync(at, { withFileTypes: true }).filter((e) => e.isDirectory())) {
  const manifest = Manifest.parse(JSON.parse(readFileSync(`${at}${name}/manifest.json`, "utf8")));
  writeFileSync(`${at}${name}/types.d.ts`, typesOf(manifest));
}
