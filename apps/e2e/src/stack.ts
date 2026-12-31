// The whole of v3 on one machine: the Worker, the console and the engine as they are
// deployed. Only OKX and Telegram are stand-ins. `bun run --filter @sunshine/e2e stack`
// runs it until it is stopped; the drills in test/ start their own.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import {
  cpSync,
  existsSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:https";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { engineCredential } from "@sunshine/shared/credential";
import * as release from "../../api/release.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url).href);
const RP = "sunshine.test";
/** Files of drills run side by side, each a whole system of its own on ports of its own. Vitest
 * numbers the processes it runs them in from one. */
const lane = Number(process.env.VITEST_POOL_ID ?? 0);
/** The port in every address a browser is given, the same for all: the pages are built once, with the
 * address of strategies' pages in them. Each browser is sent to its own system's port instead. */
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
const PORTS = {
  tls: TLS + lane * 10,
  console: 9787 + lane * 10,
  okx: 9790 + lane * 10,
  inspector: 9229 + lane,
};
/** Where a browser really finds what it asks for at the port above. */
export const LISTENS = `127.0.0.1:${PORTS.tls}`;
/** The Worker as the engine and an agent reach it, behind what a browser goes through. */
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

/** What a system that was prepared once saves for others to begin from: the Worker's database, and
 * what lets a browser and an engine be who they were there. */
export interface Saved {
  dir: string;
  setupCode: string;
  engineToken: string;
  authSecret: string;
  ownerKeys: string;
}

export class Stack {
  readonly names: Names;
  readonly dir = mkdtempSync(join(tmpdir(), "sunshine-"));
  readonly setupCode: string;
  private readonly engineToken: string;
  /** What Better Auth signs its cookies with: the sessions of one stack are no other's. */
  private readonly authSecret: string;
  private beats: NodeJS.Timeout | undefined;
  /** Under the names it goes by; and as it was kept, where it begins from another's work. */
  constructor(names: Names = DRILLS, from?: Saved) {
    this.names = names;
    this.setupCode = from?.setupCode ?? randomBytes(32).toString("hex");
    this.engineToken = from?.engineToken ?? randomBytes(32).toString("hex");
    this.authSecret = from?.authSecret ?? randomBytes(32).toString("hex");
    if (from) this.ownerKeys = from.ownerKeys;
  }
  private readonly children = new Map<string, ChildProcess>();
  /** How each of them was started, to start it again. */
  private readonly again = new Map<string, () => void>();
  /** When the console or a strategy's page was last asked for. */
  asked = Date.now();
  private proxy: Server | undefined;
  ownerKeys = "[]";
  /** Chromium takes the certificate made here by its key, and no other. */
  spki = "";
  /** Milliseconds every clock of the system is ahead of the real one. */
  private ahead = 0;
  private readonly aheadFile = join(this.dir, "ahead");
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
  /** What it wrote, or nothing where it never ran. */
  log = (name: string): string => {
    const file = join(this.dir, `${name}.log`);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };

  build(): void {
    for (const app of ["page", "console"])
      execFileSync("bun", ["run", "build"], {
        cwd: join(ROOT, "apps", app),
        stdio: "pipe",
        // The test runner sets NODE_ENV for itself. Left to that, the pages would be built for
        // development, which is not what is deployed.
        env: { ...process.env, NODE_ENV: "production", VITE_PAGE_ORIGIN: this.names.pages },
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
    // What a release writes besides the migrations, as the release writes it (release.ts).
    const released = `${release.before(this.engineToken)}\n${release.after(this.engineToken)}\n`;
    {
      const file = join(this.dir, "before.sql");
      writeFileSync(file, `${released}${before ?? ""}`);
      execFileSync(wrangler, ["d1", "execute", "sunshine", "--local", ...kept, "--file", file], {
        cwd: join(ROOT, "apps/api"),
        stdio: "pipe",
        env: { ...process.env, ...QUIET },
      });
    }
    this.startWorker();
    this.run("okx", "bun", ["test/okx.ts", String(PORTS.okx)], "apps/engine");
    await this.up();
  }

  /** The pages and the Worker alone, on what another system left: no engine and nothing to prepare.
   * For what a page shows of what is there; nothing here is answered by an engine. */
  async resume(from: Saved): Promise<void> {
    this.tls();
    cpSync(join(from.dir, "d1"), join(this.dir, "d1"), { recursive: true });
    this.startWorker();
    // Telegram and Apple are found there too.
    this.run("okx", "bun", ["test/okx.ts", String(PORTS.okx)], "apps/engine");
    await this.up();
    // The console takes an engine that says nothing for half a minute for gone. This says that it
    // is there and no more: it brings nothing and takes nothing up.
    await this.beat();
    this.beats = setInterval(() => void this.beat().catch(() => {}), 5000);
  }
  /** The number this stand-in was given as the one engine, once it started. */
  private generation: number | null = null;
  private async beat(): Promise<void> {
    // As the engine does: a session for the credential, the number it starts under, and the call
    // with the session and the number.
    const asEngine = { authorization: `Bearer ${engineCredential(this.engineToken)}` };
    const given = await fetch(`${WORKER}/engine/session`, { method: "POST", headers: asEngine });
    if (!given.ok) throw new Error(`the engine's session: ${given.status} ${await given.text()}`);
    const { token } = (await given.json()) as { token: string };
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    if (this.generation === null) {
      const begun = await fetch(`${WORKER}/engine/begin`, { method: "POST", headers });
      const said = await begun.text();
      if (!begun.ok) throw new Error(`the engine's start: ${begun.status} ${said}`);
      const started = JSON.parse(said) as { generation: number };
      this.generation = started.generation;
    }
    const said = await fetch(`${WORKER}/engine/sync`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        after: Number.MAX_SAFE_INTEGER,
        uploads: [],
        generation: this.generation,
      }),
    });
    if (!said.ok) throw new Error(`the engine's call: ${said.status} ${await said.text()}`);
  }

  /** Leaves what the Worker holds now for others to begin from, and goes on. The Worker and the
   * engine are down while it is copied, so that it is whole. */
  async save(dir: string): Promise<Saved> {
    await this.kill("engine", "SIGTERM");
    await this.kill("api", "SIGTERM");
    cpSync(join(this.dir, "d1"), join(dir, "d1"), { recursive: true });
    this.startWorker();
    await this.up();
    this.startEngine();
    const { setupCode, engineToken, authSecret, ownerKeys } = this;
    return { dir, setupCode, engineToken, authSecret, ownerKeys };
  }

  private async up(): Promise<void> {
    const up = (port: number, path: string) => async () =>
      (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) })).ok;
    await until(up(PORTS.console, "/api/me"), "the Worker", () => this.log("api"));
    await until(
      up(PORTS.okx, "/api/v5/market/index-tickers?instId=BTC-USD"),
      "the stand-in for OKX",
      () => this.log("okx"),
    );
  }

  private startWorker(): void {
    const wrangler = join(ROOT, "apps/api/node_modules/.bin/wrangler");
    const kept = ["--persist-to", join(this.dir, "d1")];
    const vars = Object.entries({
      RP_ID: this.names.rp,
      ORIGIN: this.names.console,
      SETUP_HASH: sha256(this.setupCode),
      BETTER_AUTH_SECRET: this.authSecret,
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
        // The Worker with a clock that `later` can put forward.
        "test/main.ts",
        "--port",
        String(PORTS.console),
        "--ip",
        "127.0.0.1",
        "--show-interactive-dev-session=false",
        // Each its own, or two that start at once take the same one.
        "--inspector-port",
        String(PORTS.inspector),
        ...kept,
        ...vars.flatMap(([k, v]) => ["--var", `${k}:${v}`]),
      ],
      "apps/api",
    );
  }

  /** Time passes for the Worker, the engine and the exchange together, without being waited for. A
   * page keeps its own clock: before it signs it asks the server how far that is ahead. */
  async later(seconds: number): Promise<void> {
    this.ahead += seconds * 1000;
    this.tellEngine();
    await this.okx({ ahead: this.ahead });
    const told = await fetch(`${WORKER}/api/drill/clock`, {
      method: "POST",
      body: String(this.ahead),
    });
    if (!told.ok) throw new Error(`the Worker's clock: ${told.status} ${await told.text()}`);
  }
  /** Whole at every moment the engine reads it, running or started later. */
  private tellEngine(): void {
    const next = `${this.aheadFile}.next`;
    writeFileSync(next, String(this.ahead));
    renameSync(next, this.aheadFile);
  }

  startEngine(env: Record<string, string> = {}): void {
    this.tellEngine();
    this.run("engine", "bun", ["test/main.ts"], "apps/engine", {
      DATA_DIR: join(this.dir, "engine"),
      CONSOLE_URL: WORKER,
      ENGINE_TOKEN: this.engineToken,
      OWNER_KEYS: this.ownerKeys,
      RP_ID: this.names.rp,
      CONSOLE_ORIGIN: this.names.console,
      TRADING_ENABLED: "true",
      STAND_IN: OKX,
      AHEAD_FILE: this.aheadFile,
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
    }).listen(PORTS.tls, "127.0.0.1");
  }

  async stop(): Promise<void> {
    clearInterval(this.beats);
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
