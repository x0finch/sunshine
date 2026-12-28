// Writes dist: the shell as one file, for it can fetch nothing, and the headers that hold it.
import { mkdirSync, writeFileSync } from "node:fs";

const at = (path: string) => new URL(`../${path}`, import.meta.url);
const built = await Bun.build({
  entrypoints: [Bun.fileURLToPath(at("src/shell.ts"))],
  format: "iife",
  minify: true,
  target: "browser",
});
const script = (await built.outputs[0]!.text()).replaceAll("</script", "<\\/script");
const font = Buffer.from(
  await Bun.file(
    Bun.fileURLToPath(
      import.meta.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"),
    ),
  ).arrayBuffer(),
).toString("base64");
const style = `@font-face{font-family:"Inter Variable";font-weight:100 900;src:url(data:font/woff2;base64,${font}) format("woff2")}
${await Bun.file(Bun.fileURLToPath(at("src/shell.css"))).text()}`;

/** What holds even for a page that is opened by itself and not in the console's frame. It says nothing
 * of WebRTC, which the shell takes away itself. */
export const POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "object-src 'none'",
  "sandbox allow-scripts",
].join("; ");
mkdirSync(at("dist"), { recursive: true });
writeFileSync(
  at("dist/index.html"),
  `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sunshine</title>
<style>${style}</style>
<body><script>${script}</script></body>
</html>
`,
);
// A browser connects to where a page means to go before it asks the policy, and a host's name can carry
// what the page knows. Connection-Allowlist stops that in Chrome from 152 on; Safari has nothing like it.
writeFileSync(
  at("dist/_headers"),
  `/*
  Content-Security-Policy: ${POLICY}
  Connection-Allowlist: ();webrtc=block
  Permissions-Policy: publickey-credentials-get=(), publickey-credentials-create=(), camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-DNS-Prefetch-Control: off
  Strict-Transport-Security: max-age=31536000
  Cache-Control: no-cache
`,
);
