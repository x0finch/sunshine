// The whole of v3 on one machine: the Worker, the console, the signing page and the engine as
// they are deployed. Only OKX and Telegram are stand-ins. `pnpm --filter @sunshine/e2e stack`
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
const TLS = 9443;
const QUIET = { WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false", CI: "1" };
export const CONSOLE = `https://console.${RP}:${TLS}`;
export const SIGN = `https://sign.${RP}:${TLS}`;
const PORTS = { console: 9787, sign: 9788, okx: 9790 };
export const OKX = `http://127.0.0.1:${PORTS.okx}`;
/** The phone's trade key, which only the stand-in for OKX knows (tests/v3/fake_okx.py). */
export const TRADE_KEY = {
  "API Key": "trade-key",
  "Secret Key": "trade-secret",
  Passphrase: "trade-pass",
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

export class Stack {
  readonly dir = mkdtempSync(join(tmpdir(), "sunshine-"));
  readonly setupCode = randomBytes(32).toString("hex");
  private readonly engineToken = randomBytes(32).toString("hex");
  private readonly children = new Map<string, ChildProcess>();
  private proxy: Server | undefined;
  ownerKeys = "[]";
  /** Chromium takes the certificate made here by its key, and no other. */
  spki = "";
  /** Requests to the console that are refused, as if Cloudflare were down. */
  consoleDown = false;
  /** Changes what the browser is told of an order, as someone in between could. */
  tamper: ((body: string) => string) | undefined;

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
    const env = { ...process.env, VITE_CONSOLE_ORIGIN: CONSOLE, VITE_RP_ID: RP };
    for (const app of ["console", "sign"])
      execFileSync("pnpm", ["run", "build"], {
        cwd: join(ROOT, "apps", app),
        env,
        stdio: "pipe",
      });
  }

  async start(): Promise<void> {
    this.tls();
    const wrangler = join(ROOT, "apps/api/node_modules/.bin/wrangler");
    const kept = ["--persist-to", join(this.dir, "d1")];
    execFileSync(wrangler, ["d1", "migrations", "apply", "sunshine", "--local", ...kept], {
      cwd: join(ROOT, "apps/api"),
      stdio: "pipe",
      env: { ...process.env, ...QUIET },
    });
    const vars = Object.entries({
      RP_ID: RP,
      ORIGIN: CONSOLE,
      SIGN_ORIGIN: SIGN,
      SETUP_HASH: sha256(this.setupCode),
      ENGINE_HASH: sha256(this.engineToken),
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
    this.run(
      "sign",
      join(ROOT, "apps/sign/node_modules/.bin/wrangler"),
      [
        "dev",
        "--port",
        String(PORTS.sign),
        "--inspector-port",
        "9239",
        "--ip",
        "127.0.0.1",
        "--show-interactive-dev-session=false",
        ...kept,
      ],
      "apps/sign",
    );
    this.run(
      "okx",
      "uv",
      ["run", "--no-sync", "python", "-m", "tests.v3.fake_okx", String(PORTS.okx)],
      "apps/engine",
    );
    const up = (port: number, path: string) => async () =>
      (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) })).ok;
    await until(up(PORTS.console, "/api/me"), "the Worker", () => this.log("api"));
    await until(up(PORTS.sign, "/"), "the signing page", () => this.log("sign"));
    await until(
      up(PORTS.okx, "/api/v5/market/index-tickers?instId=BTC-USD"),
      "the stand-in for OKX",
      () => this.log("okx"),
    );
  }

  startEngine(env: Record<string, string> = {}): void {
    const read = { key: "read-key", secret: "read-secret", passphrase: "read-pass" };
    this.run("engine", "uv", ["run", "--no-sync", "python", "-m", "engine"], "apps/engine", {
      DATA_DIR: join(this.dir, "engine"),
      CONSOLE_URL: `http://127.0.0.1:${PORTS.console}`,
      ENGINE_TOKEN: this.engineToken,
      OWNER_KEYS: this.ownerKeys,
      RP_ID: RP,
      CONSOLE_ORIGIN: CONSOLE,
      SIGN_ORIGIN: SIGN,
      TOTAL_LIMIT_USD: "500",
      ORDER_LIMIT_USD: "200",
      TRADING_ENABLED: "true",
      READ_KEY_OKX: JSON.stringify(read),
      VENUE_URLS: JSON.stringify({ okx: OKX }),
      TELEGRAM_URL: OKX,
      TELEGRAM_TOKEN: "bot",
      TELEGRAM_CHAT: "1",
      ...env,
    });
  }

  /** Sets how the stand-in for OKX behaves, and says what reached it. */
  async okx(change: Record<string, unknown> = {}): Promise<{ sent: number; telegram: string[] }> {
    const r = await fetch(`${OKX}/control`, { method: "POST", body: JSON.stringify(change) });
    return (await r.json()) as { sent: number; telegram: string[] };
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
    this.proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      const signing = req.headers.host?.startsWith("sign.");
      if (!signing && this.consoleDown) return void res.writeHead(503).end();
      const to = request(
        {
          port: signing ? PORTS.sign : PORTS.console,
          host: "127.0.0.1",
          method: req.method,
          path: req.url,
          // With another host in it, `wrangler dev` changes the Origin header too.
          headers: {
            ...req.headers,
            host: `127.0.0.1:${signing ? PORTS.sign : PORTS.console}`,
            "accept-encoding": "identity",
          },
        },
        (from) => {
          const change = req.url?.startsWith("/api/orders/") ? this.tamper : undefined;
          const { "content-length": _, ...headers } = from.headers;
          res.writeHead(from.statusCode ?? 502, change ? headers : from.headers);
          if (change === undefined) return void from.pipe(res);
          const parts: Buffer[] = [];
          from
            .on("data", (d: Buffer) => parts.push(d))
            .on("end", () => res.end(change(Buffer.concat(parts).toString())));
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
  console.log(`Point *.${RP} at 127.0.0.1. After the setup, paste the owner's public key here:`);
  process.stdin.on("data", (d) => {
    s.ownerKeys = d.toString().trim() || "[]";
    void s.kill("engine").then(() => s.startEngine());
  });
  process.on("SIGINT", () => void s.stop().then(() => process.exit()));
}
