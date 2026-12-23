// Writes src/example.ts, the example an agent reads in the guide, from the package the engine's
// own tests run.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url).href);
export const source = (): string => {
  const files = ["strategy.py", "manifest.json", "ui.json"].map((f) => [
    f,
    readFileSync(at(`../../engine/packages/vol-watch/${f}`), "utf8"),
  ]);
  const text = JSON.stringify(Object.fromEntries(files), null, 2);
  return `// Written by scripts/write-example.ts.\nexport const example: Record<string, string> = ${text};\n`;
};
if (import.meta.main) writeFileSync(at("../src/example.ts"), source());
