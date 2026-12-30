// Runs after the build. The page may run its own files and the short scripts in its shell,
// known by their hashes, and nothing else.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { crc32, deflateSync } from "node:zlib";
import { FIRST_LOOK } from "@sunshine/kit/look";
import { LAUNCH_SCREENS, launchFile } from "../src/launch.ts";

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
  // A strategy's own page, and no other frame.
  `frame-src ${process.env.VITE_PAGE_ORIGIN || "'none'"}`,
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

// What the console says without a network, and the worker that hands it out. The worker keeps this
// page and nothing else: the app is always the version last released. The page is whole in two
// files, for no other can be had then.
const styles = /href="(\/assets\/styles-[^"]+\.css)"/.exec(html)![1]!;
const offline = `<!doctype html>
<html lang="zh-CN" class="${/<html[^>]* class="([^"]*)"/.exec(html)![1]!}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Sunshine</title>
<style>${readFileSync(new URL(`.${styles}`, dist), "utf8")}</style>
<script>${FIRST_LOOK}</script>
</head>
<body><div id="root"></div><script src="/offline.js"></script></body>
</html>
`;
writeFileSync(new URL("offline.html", dist), offline);
// A browser fetches the page again only when the worker itself has changed.
const kept = createHash("sha256")
  .update(offline)
  .update(readFileSync(new URL("offline.js", dist)))
  .digest("hex");
const worker = readFileSync(new URL("../src/offline/sw.ts", import.meta.url), "utf8");
writeFileSync(new URL("sw.js", dist), `${stripTypeScriptTypes(worker)}// ${kept}\n`);

const theme = readFileSync(new URL("../../../packages/kit/src/theme.css", import.meta.url), "utf8");
/** The page's ground: the dark look's stands first, then the light one's. */
const [darkGround, lightGround] = [...theme.matchAll(/--background: (#[0-9a-f]{6})/g)].map(
  (m) => m[1]!,
) as [string, string];

/** A PNG of one colour, for what an iPhone shows before the first page: the page's own ground. */
function plain(width: number, height: number, hex: string): Buffer {
  const part = (type: string, data: Buffer) => {
    const named = Buffer.concat([Buffer.from(type), data]);
    const [long, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    long.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(named));
    return Buffer.concat([long, named, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  // One bit a pixel, out of a palette of one.
  head.set([1, 3, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    part("IHDR", head),
    part("PLTE", Buffer.from(hex.slice(1), "hex")),
    part("IDAT", deflateSync(Buffer.alloc((1 + Math.ceil(width / 8)) * height))),
    part("IEND", Buffer.alloc(0)),
  ]);
}
mkdirSync(new URL("launch/", dist), { recursive: true });
for (const [w, h, dpr] of LAUNCH_SCREENS)
  for (const [look, ground] of [
    ["dark", darkGround],
    ["light", lightGround],
  ] as const)
    writeFileSync(
      new URL(`.${launchFile(w, h, dpr, look)}`, dist),
      plain(w * dpr, h * dpr, ground),
    );

// What a phone needs to put the console on the home screen.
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
    background_color: darkGround,
    theme_color: darkGround,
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
