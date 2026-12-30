// Writes src/example.ts, the example an agent reads in the guide, from the package the engine's
// own tests run, and the types it is written against.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (path: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../engine/packages/${path}`, import.meta.url).href),
    "utf8",
  );
export const parts = () => ({
  example: Object.fromEntries(
    ["strategy.ts", "manifest.json", "page.html"].map((f) => [f, read(`vol-watch/${f}`)]),
  ) as Record<string, string>,
  types: read("sunshine.d.ts"),
});
if (import.meta.main) {
  const { example, types } = parts();
  const text = `// Written by scripts/write-example.ts.
export const example: Record<string, string> = ${JSON.stringify(example, null, 2)};
export const types = ${JSON.stringify(types)};
`;
  writeFileSync(fileURLToPath(new URL("../src/example.ts", import.meta.url).href), text);
}
