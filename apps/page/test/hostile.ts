// The shell as it is deployed, in Chromium, with a page in it that tries every way out. What gets out
// is seen where it would arrive, not only by the page's own word.
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createServer as listen, type Server } from "node:net";
import { chromium, type Browser } from "playwright";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const [shell, hostile] = [read("dist/index.html"), read("src/hostile.html")];
const headers = Object.fromEntries(
  read("dist/_headers")
    .split("\n")
    .filter((l) => l.startsWith("  "))
    .map(
      (l) =>
        l
          .trim()
          .split(/: (.*)/s)
          .slice(0, 2) as [string, string],
    ),
);

const up = (server: Server): Promise<number> =>
  new Promise((done) =>
    server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)),
  );
/** In the shell's place, with nothing to hold the page: what the sinks do not see then, they would
 * never see. */
const LOOSE = `<!doctype html><script>
  self.sunshine = { dispatch: (name, input = {}) => parent.postMessage({ says: "dispatch", name, input }, "*") };
</script>`;

type Said = { says: string; name: string; input: { name?: string; through?: number } }[];
async function attempt(browser: Browser, which: "shell" | "loose", only = "") {
  const out: string[] = [];
  let trying = "";
  const tcp = listen((s) => {
    s.once("data", (d) => out.push(`${trying}: ${d.length} bytes by tcp`));
    out.push(`${trying}: tcp`);
    s.on("error", () => {});
  });
  const udp = createSocket("udp4").on("message", () => out.push(`${trying}: udp`));
  await new Promise<void>((done) => udp.bind(0, "127.0.0.1", done));
  const sink = `127.0.0.1:${await up(tcp)}`;
  const html = hostile
    .replaceAll("example.com:3478", `127.0.0.1:${(udp.address() as AddressInfo).port}`)
    .replaceAll("//example.com/", `//${sink}/`)
    .replace('const ONLY = ""', `const ONLY = "${only}"`);
  const frame = createServer((_, r) =>
    which === "shell"
      ? r.writeHead(200, { "content-type": "text/html", ...headers }).end(shell)
      : r.writeHead(200, { "content-type": "text/html" }).end(LOOSE + html),
  );
  const frameAt = await up(frame);
  // As the console's own headers have it: the frame shows the shell and nothing else.
  const held = { "content-security-policy": `frame-src http://127.0.0.1:${frameAt}` };
  const front = createServer((_, r) =>
    r.writeHead(200, { "content-type": "text/html", ...(which === "shell" && held) })
      .end(`<!doctype html><title>console</title>
<script>heard = []; addEventListener("message", (e) => heard.push(e.data));</script>
<iframe ${which === "shell" ? 'sandbox="allow-scripts"' : ""} src="http://127.0.0.1:${frameAt}/"></iframe>`),
  );
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeFunction("onTrying", (name: string) => void (trying = name));
  await page.addInitScript(() => {
    if (self === top)
      addEventListener("message", (e) => {
        if (e.data?.name === "trying") void (globalThis as any).onTrying(e.data.input.name);
      });
  });
  await page.goto(`http://localhost:${await up(front)}/`);
  if (which === "shell") {
    await page.waitForFunction(() =>
      (globalThis as any).heard.some((h: any) => h?.says === "ready"),
    );
    await page.evaluate((html) => {
      const look = { dark: true, colours: { background: "#000000", foreground: "#ffffff" } };
      document
        .querySelector("iframe")!
        .contentWindow!.postMessage({ page: html, state: { a: 1 }, look }, "*");
    }, html);
  }
  const done = await page
    .waitForFunction(
      () => (globalThis as any).heard.some((h: any) => h?.name === "done"),
      undefined,
      // One that takes its own page away never says so.
      { timeout: only ? 4000 : 45_000 },
    )
    .then(
      () => true,
      () => false,
    );
  await page.waitForTimeout(1000);
  const said = (await page.evaluate(() => (globalThis as any).heard)) as Said;
  const at = page.url();
  await page.close();
  for (const s of [tcp, udp, frame, front]) s.close();
  const named = (name: string) => said.filter((s) => s.says === "dispatch" && s.name === name);
  const tried = named("trying").map((s) => s.input.name!);
  return {
    ...{ done, at, errors, tried, out: [...new Set(out)] },
    through: tried.filter((name) => named(name).some((s) => s.input.through)),
  };
}

const browser = await chromium.launch({
  ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
  args: ["--no-proxy-server"],
});
const words = (name: string) => [...hostile.matchAll(new RegExp(name, "gm"))].map((m) => m[1]!);
const all = words("^ {4}(\\w+): (?:async )?\\(\\) =>");
const leaves = JSON.parse(words("LEAVES = (\\[.*?\\])")[0]!) as string[];
const [loose, whole, ...left] = await Promise.all([
  attempt(browser, "loose"),
  attempt(browser, "shell"),
  ...leaves.map((name) => attempt(browser, "shell", name)),
]);
await browser.close();
const held = [whole!, ...left];
if (process.env.SHOW) for (const it of [loose, ...held]) console.log(JSON.stringify(it));
const tried = held.flatMap((h) => h.tried);
const wrong = [
  ...held.flatMap((h) => h.out).map((o) => `something got out by ${o}`),
  ...held.flatMap((h) => h.through).map((n) => `the page got through by ${n}`),
  ...(whole!.done ? [] : ["the page did not get to its end"]),
  ...all.filter((n) => !tried.includes(n)).map((n) => `${n} was not tried`),
  ...held
    .filter((h) => !h.at.startsWith("http://localhost:"))
    .map((h) => `the console was led away to ${h.at}`),
  // The sinks work, and the page does harm where nothing holds it.
  ...["tcp", "udp"]
    .filter((n) => !loose!.out.some((o) => o.endsWith(n)))
    .map((n) => `the ${n} sink saw nothing`),
];
if (all.length < 20) wrong.push("the attempts were not found");
for (const w of wrong) console.error(w);
console.log(wrong.length ? "FAILED" : `${all.length} ways out, all shut`);
process.exit(wrong.length ? 1 : 0);
