import { createHighlighterCore, createCssVariablesTheme } from "shiki/core";
// The other engine is WebAssembly, which the page's policy forbids.
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import json from "shiki/langs/json.mjs";
import typescript from "shiki/langs/typescript.mjs";

export interface Token {
  text: string;
  style: { color?: string };
}
const shiki = createHighlighterCore({
  themes: [createCssVariablesTheme({ name: "sunshine", variablePrefix: "--code-" })],
  langs: [json, typescript],
  engine: createJavaScriptRegexEngine(),
});

export async function highlight(text: string, path: string): Promise<Token[][]> {
  const lang = path.endsWith(".ts") ? "typescript" : path.endsWith(".json") ? "json" : "text";
  const { tokens } = (await shiki).codeToTokens(text, { lang, theme: "sunshine" });
  return tokens.map((line) =>
    line.map((t) => ({ text: t.content, style: t.color ? { color: t.color } : {} })),
  );
}
