// Writes contracts/schemas/package_manifest.schema.json, which the engine reads.
import { writeFileSync } from "node:fs";
import { manifestSchema } from "./schemas.ts";

writeFileSync(
  new URL("../../../contracts/schemas/package_manifest.schema.json", import.meta.url),
  `${JSON.stringify(manifestSchema(), null, 2)}\n`,
);
