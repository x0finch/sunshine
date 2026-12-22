// Runs after the build. The page may run its own files and the two short scripts in its shell,
// known by their hashes, and nothing else.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const dist = new URL("../dist/client/", import.meta.url);
const html = readFileSync(new URL("index.html", dist), "utf8");
const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
  (m) => m[1]!,
);
const hashes = inline.map((s) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`);
const policy = [
  "default-src 'none'",
  `script-src 'self' ${hashes.join(" ")}`,
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
writeFileSync(
  new URL("_headers", dist),
  `/*
  Content-Security-Policy: ${policy}
  Referrer-Policy: same-origin
  X-Content-Type-Options: nosniff
  Strict-Transport-Security: max-age=31536000
/assets/*
  Cache-Control: public, max-age=31536000, immutable
`,
);

// What a phone needs to put the console on the home screen. There is no service worker: the
// console is of no use without the network, and so the app is always the version last released.
const theme = readFileSync(new URL("../../../packages/kit/src/theme.css", import.meta.url), "utf8");
const colour = /--background: (#[0-9a-f]{6})/.exec(theme)![1]!;
writeFileSync(
  new URL("app.webmanifest", dist),
  JSON.stringify({
    id: "/",
    name: "Sunshine",
    short_name: "Sunshine",
    lang: "zh-CN",
    start_url: "/orders",
    scope: "/",
    display: "standalone",
    background_color: colour,
    theme_color: colour,
    icons: [192, 512].flatMap((n) =>
      ["any", "maskable"].map((purpose) => ({
        src: `/icon-${n}.png`,
        sizes: `${n}x${n}`,
        type: "image/png",
        purpose,
      })),
    ),
  }),
);
