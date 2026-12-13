import type { Json } from "./json";

/**
 * The engine's own files a code bundle refers to without carrying them, by the names the
 * supervisor publishes them under: a settings file named in a JSON file's `settings_file`, and
 * an `arb` module a Python file imports. In the order first named.
 */
export function builtinRefs(bundle: Json): string[] {
  const files = (bundle as { files?: unknown } | null)?.files;
  if (files === null || typeof files !== "object") return [];
  const found = new Set<string>();
  for (const [path, text] of Object.entries(files as Record<string, unknown>)) {
    if (typeof text !== "string") continue;
    if (path.endsWith(".json")) {
      try {
        const name = (JSON.parse(text) as { settings_file?: unknown } | null)?.settings_file;
        if (typeof name === "string" && /^strategy\.[a-z0-9_-]{1,48}\.yaml$/.test(name)) {
          found.add(`config/${name}`);
        }
      } catch {
        // Not JSON: nothing it names.
      }
    }
    if (path.endsWith(".py")) {
      for (const m of text.matchAll(/^\s*(?:from|import)\s+(arb(?:\.[a-z0-9_]+)+)/gm)) {
        found.add(`${m[1]!.replaceAll(".", "/")}.py`);
      }
    }
  }
  return [...found];
}
