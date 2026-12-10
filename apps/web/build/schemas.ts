// The signing machine's `schema.ts` reads contracts/schemas from disk and compiles them with
// ajv when it is imported. A Worker has no disk and may not compile code from strings, so the
// console's Worker build swaps that module for one compiled here, at build time, from the same
// files, with the same ajv options. test/schemas.test.ts holds the two to the same verdicts.
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import standaloneCode from "ajv/dist/standalone/index.js";
import type { Plugin } from "vite";

const ID = "\0sunshine-precompiled-schemas";
const SCHEMAS = new URL("../../../contracts/schemas/", import.meta.url);
const PREFIX = "https://sunshine.local/contracts/";

/** The options of the signer's own ajv instance (apps/signer/src/schema.ts). */
export const AJV_OPTIONS = { allErrors: true, strict: true, strictRequired: false } as const;

export function precompiledSource(): string {
  const ajv = new Ajv2020({ ...AJV_OPTIONS, code: { source: true, esm: true } });
  const names: string[] = [];
  for (const file of readdirSync(SCHEMAS).sort()) {
    ajv.addSchema(JSON.parse(readFileSync(new URL(file, SCHEMAS), "utf8")));
    names.push(file.replace(/\.schema\.json$/, ""));
  }
  const exports = Object.fromEntries(names.map((n, i) => [`v${i}`, `${PREFIX}${n}.schema.json`]));
  // The generated code takes ajv's runtime helpers with require(); a Worker module imports them.
  const helpers = new Map<string, string>();
  const compiled = standaloneCode(ajv, exports).replace(/require\("([^"]+)"\)/g, (_, path) => {
    if (!helpers.has(path)) helpers.set(path, `helper${helpers.size}`);
    return helpers.get(path) as string;
  });
  // The helpers are CommonJS modules that set __esModule. The Worker's bundler honours it, so a
  // namespace import's `default` is the helper itself. Node does not, so there `default` is
  // module.exports, which holds the helper under `default`. The code wants module.exports.
  const imports = [...helpers]
    .map(
      ([path, name]) =>
        `import * as ${name}Module from ${JSON.stringify(`${path}.js`)};\n` +
        `const ${name} = typeof ${name}Module.default === "function" ? ${name}Module : ${name}Module.default;`,
    )
    .join("\n");
  const table = names.map((n, i) => `  ${JSON.stringify(n)}: v${i},`).join("\n");
  return `${imports}
${compiled}
const byName = {
${table}
};
export function validator(name) {
  const fn = byName[name];
  if (fn === undefined) throw new Error(\`schema \${name} not found\`);
  return fn;
}
export const isItem = validator("item.v2");
export const isReceipt = validator("receipt");
export function errors(fn) {
  if (!fn.errors) return "No errors";
  return fn.errors.map((e) => \`data\${e.instancePath} \${e.message}\`).join(", ");
}
`;
}

/** Replaces the signer's schema module in the server build. */
export function precompiledSchemas(): Plugin {
  return {
    name: "sunshine-precompiled-schemas",
    enforce: "pre",
    applyToEnvironment: (env) => env.name !== "client",
    resolveId(id, importer) {
      if (id === "@sunshine/signer/schema") return ID;
      if (id === "./schema.ts" && importer?.includes("/apps/signer/src/")) return ID;
      return null;
    },
    load(id) {
      return id === ID ? precompiledSource() : null;
    },
  };
}
