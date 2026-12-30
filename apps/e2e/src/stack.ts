// The whole of v3 on one machine: the Worker, the console and the engine as they are
// deployed. Only OKX and Telegram are stand-ins. `bun run --filter @sunshine/e2e stack`
// runs it until it is stopped; the drills in test/ start their own.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:https";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url).href);
const RP = "sunshine.test";
/** Where it answers on this machine, with a certificate of its own. */
export const TLS = 9443;
/** Where strategies' own pages run: another domain, as in earnest. */
export const PAGES = `https://page.strategies.test:${TLS}`;
const QUIET = { WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false", CI: "1" };
export const CONSOLE = `https://console.${RP}:${TLS}`;
/** The names it goes by: those of the drills, or those under which something else reaches it. */
export interface Names {
  /** The domain the passkeys belong to. */
  rp: string;
  console: string;
  /** The origin of strategies' own pages, which is never the console's. */
  pages: string;
}
const DRILLS: Names = { rp: RP, console: CONSOLE, pages: PAGES };
const PORTS = { console: 9787, okx: 9790 };
/** The Worker itself, as only this machine reaches it. */
export const WORKER = `http://127.0.0.1:${PORTS.console}`;
export const OKX = `http://127.0.0.1:${PORTS.okx}`;
/** The keys the stand-in for OKX knows (apps/engine/test/okx.ts). */
export const KEYS = {
  交易: { "API Key": "trade-key", "Secret Key": "trade-secret", Passphrase: "trade-pass" },
  只读: { "API Key": "read-key", "Secret Key": "read-secret", Passphrase: "read-pass" },
};
/** What OKX says each of them may do. */
export const KEYS_AS_THEY_ARE = {
  "trade-key": { perm: "read_only,trade", ip: "10.0.0.1", label: "phone" },
  "read-key": { perm: "read_only", ip: "", label: "engine" },
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(what: () => Promise<boolean>, name: string, log: () => string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await what().catch(() => false)) return;
    await wait(200);
  }
  throw new Error(`${name} did not come up:\n${log().slice(-3000)}`);
}

interface Told {
  sent: number;
  telegram: string[];
  pushed: { authorization: string; body: string }[];
}

export class Stack {
  readonly names: Names;
  constructor(names: Names = DRILLS) {
    this.names = names;
  }
  readonly dir = mkdtempSync(join(tmpdir(), "sunshine-"));
  readonly setupCode = randomBytes(32).toString("hex");
  private readonly engineToken = randomBytes(32).toString("hex");
  private readonly children = new Map<string, ChildProcess>();
  /** How each of them was started, to start it again. */
  private readonly again = new Map<string, () => void>();
  /** When the console or a strategy's page was last asked for. */
  asked = Date.now();
  private proxy: Server | undefined;
  ownerKeys = "[]";
  /** Chromium takes the certificate made here by its key, and no other. */
  spki = "";
  /** Requests to the console that are refused, as if Cloudflare were down. */
  consoleDown = false;
  /** Changes what the browser is told of orders and requests, as someone in between could. */
  tamper: ((body: string, path: string) => string) | undefined;

  private run(
    name: string,
    command: string,
    args: string[],
    cwd: string,
    env: Record<string, string> = {},
  ): void {
    const log = createWriteStream(join(this.dir, `${name}.log`), { flags: "a" });
    const child = spawn(command, args, {
      cwd: join(ROOT, cwd),
      env: { ...process.env, ...QUIET, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    this.children.set(name, child);
    this.again.set(name, () => this.run(name, command, args, cwd, env));
  }
  /** Starts again whatever of it has ended by itself, as it was started; says which. A drill ends
   * parts of it on purpose and never asks for this. */
  revive(): string[] {
    const ended = [...this.children].filter(
      ([, c]) => c.exitCode !== null || c.signalCode !== null,
    );
    for (const [name] of ended) this.again.get(name)!();
    return ended.map(([name]) => name);
  }
  async kill(name: string, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
    const child = this.children.get(name);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((done) => child.once("exit", done));
    process.kill(-child.pid!, signal);
    await gone;
  }
  log = (name: string): string => readFileSync(join(this.dir, `${name}.log`), "utf8");

  build(): void {
    for (const app of ["page", "console"])
      execFileSync("bun", ["run", "build"], {
        cwd: join(ROOT, "apps", app),
        stdio: "pipe",
        env: { ...process.env, VITE_PAGE_ORIGIN: this.names.pages },
      });
  }

  async start(before?: string): Promise<void> {
    this.tls();
    const wrangler = join(ROOT, "apps/api/node_modules/.bin/wrangler");
    const kept = ["--persist-to", join(this.dir, "d1")];
    execFileSync(wrangler, ["d1", "migrations", "apply", "sunshine", "--local", ...kept], {
      cwd: join(ROOT, "apps/api"),
      stdio: "pipe",
      env: { ...process.env, ...QUIET },
    });
    if (before) {
      const file = join(this.dir, "before.sql");
      writeFileSync(file, before);
      execFileSync(wrangler, ["d1", "execute", "sunshine", "--local", ...kept, "--file", file], {
        cwd: join(ROOT, "apps/api"),
        stdio: "pipe",
        env: { ...process.env, ...QUIET },
      });
    }
    const vars = Object.entries({
      RP_ID: this.names.rp,
      ORIGIN: this.names.console,
      SETUP_HASH: sha256(this.setupCode),
      ENGINE_HASH: sha256(this.engineToken),
      TELEGRAM_URL: OKX,
      TELEGRAM_TOKEN: "bot",
      TELEGRAM_CHAT: "1",
      PUSH_URL: OKX,
    });
    this.run(
      "api",
      wrangler,
      [
        "dev",
        "--port",
        String(PORTS.console),
        "--ip",
        "127.0.0.1",
        "--show-interactive-dev-session=false",
        ...kept,
        ...vars.flatMap(([k, v]) => ["--var", `${k}:${v}`]),
      ],
      "apps/api",
    );
    this.run("okx", "bun", ["test/okx.ts", String(PORTS.okx)], "apps/engine");
    const up = (port: number, path: string) => async () =>
      (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) })).ok;
    await until(up(PORTS.console, "/api/me"), "the Worker", () => this.log("api"));
    await until(
      up(PORTS.okx, "/api/v5/market/index-tickers?instId=BTC-USD"),
      "the stand-in for OKX",
      () => this.log("okx"),
    );
  }

  startEngine(env: Record<string, string> = {}): void {
    this.run("engine", "bun", ["test/main.ts"], "apps/engine", {
      DATA_DIR: join(this.dir, "engine"),
      CONSOLE_URL: `http://127.0.0.1:${PORTS.console}`,
      ENGINE_TOKEN: this.engineToken,
      OWNER_KEYS: this.ownerKeys,
      RP_ID: this.names.rp,
      CONSOLE_ORIGIN: this.names.console,
      TRADING_ENABLED: "true",
      STAND_IN: OKX,
      ...env,
    });
  }

  /** Sets how the stand-in for OKX behaves, and says what reached it. */
  async okx(change: Record<string, unknown> = {}): Promise<Told> {
    const r = await fetch(`${OKX}/control`, { method: "POST", body: JSON.stringify(change) });
    return (await r.json()) as Told;
  }

  private tls(): void {
    mkdirSync(this.dir, { recursive: true });
    const [key, cert] = [join(this.dir, "key.pem"), join(this.dir, "cert.pem")];
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "2",
        "-subj",
        `/CN=${RP}`,
        "-addext",
        `subjectAltName=DNS:*.${RP}`,
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "pipe" },
    );
    const der = new X509Certificate(readFileSync(cert)).publicKey.export({
      type: "spki",
      format: "der",
    });
    this.spki = createHash("sha256").update(der).digest("base64");
    const shell = join(ROOT, "apps/page/dist");
    const headers = Object.fromEntries(
      readFileSync(join(shell, "_headers"), "utf8")
        .split("\n")
        .filter((l) => l.startsWith("  "))
        .map((l) => /^ {2}([^:]+): (.*)$/.exec(l)!.slice(1)),
    ) as Record<string, string>;
    const page = readFileSync(join(shell, "index.html"));
    this.proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      this.asked = Date.now();
      if (req.headers.host === new URL(this.names.pages).host)
        return void res.writeHead(200, { "content-type": "text/html", ...headers }).end(page);
      if (this.consoleDown) return void res.writeHead(503).end();
      const to = request(
        {
          port: PORTS.console,
          host: "127.0.0.1",
          method: req.method,
          path: req.url,
          // With another host in it, `wrangler dev` changes the Origin header too.
          headers: {
            ...req.headers,
            host: `127.0.0.1:${PORTS.console}`,
            "accept-encoding": "identity",
          },
        },
        (from) => {
          const change = /^\/api\/(orders|requests)/.test(req.url ?? "") ? this.tamper : undefined;
          const { "content-length": _, ...headers } = from.headers;
          res.writeHead(from.statusCode ?? 502, change ? headers : from.headers);
          if (change === undefined) return void from.pipe(res);
          const parts: Buffer[] = [];
          from
            .on("data", (d: Buffer) => parts.push(d))
            .on("end", () => res.end(change(Buffer.concat(parts).toString(), req.url!)));
        },
      );
      to.on("error", () => res.writeHead(502).end());
      req.pipe(to);
    }).listen(TLS, "127.0.0.1");
  }

  async stop(): Promise<void> {
    await Promise.all([...this.children.keys()].map((n) => this.kill(n)));
    this.proxy?.closeAllConnections();
    this.proxy?.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const s = new Stack();
  s.build();
  await s.start();
  const save = join(s.dir, "owner-keys.json");
  writeFileSync(save, "[]");
  console.log(`Console: ${CONSOLE}\nSetup code: ${s.setupCode}\nLogs: ${s.dir}\n`);
  console.log(
    `Point ${new URL(PAGES).hostname} and *.${RP} at 127.0.0.1. After the setup, paste the owner's public key here:`,
  );
  process.stdin.on("data", (d) => {
    s.ownerKeys = d.toString().trim() || "[]";
    void s.kill("engine").then(() => s.startEngine());
  });
  process.on("SIGINT", () => void s.stop().then(() => process.exit()));
}
