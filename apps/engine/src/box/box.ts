// A package's process, and the calls the engine makes into it.
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CODE } from "@sunshine/strategy/package";
import type { Config } from "../config.ts";
import { Failed, Gone, messageOf, Refused, sleep, Stopped } from "../util.ts";

const HERE = import.meta.dirname;
/** Everything of the engine: its code, its libraries and the rest of the repository. */
const ENGINE = resolve(HERE, "../../../..");
const SANDBOX = "/sandbox";
const FIRST_UID = 20001;
// Places that may hold another process's files. A Fly machine also mounts its root filesystem's
// writable layer at /.fly-upper-layer, where every file written at run time is in reach again.
const HIDDEN = ["/tmp", "/var", "/run", "/dev/shm", "/root", "/home", "/srv", "/.fly-upper-layer"];
const MAX_LINE = 4 << 20;
const LAST_WORDS = 40;
let uids = FIRST_UID;

export type Answers = (what: string, given: unknown[]) => Promise<unknown>;
export interface Said {
  value: unknown;
  did: unknown[][];
  memory: unknown;
}
interface Call {
  context?: object;
  answers?: Answers;
  /** Hears what the process tells as it happens, which needs no answer (wire.ts `note`). */
  notes?: (note: unknown[]) => void;
  seconds: number;
}

/** What a package may import beside Bun's own, in the version the engine has. */
function libraries(code: string): void {
  const from = dirname(fileURLToPath(import.meta.resolve("decimal.js")));
  const to = join(code, "node_modules/decimal.js");
  mkdirSync(to, { recursive: true });
  for (const f of ["package.json", "decimal.js", "decimal.mjs"])
    copyFileSync(join(from, f), join(to, f));
}

function readable(dir: string): void {
  chmodSync(dir, 0o755);
  for (const f of readdirSync(dir, { withFileTypes: true }))
    if (f.isDirectory()) readable(join(dir, f.name));
    else chmodSync(join(dir, f.name), 0o644);
}

/** Starts a package's code. */
export type StartBox = (files: Record<string, string>) => Promise<Box>;

export class Box {
  /** What it printed last. */
  readonly lastWords: string[] = [];
  readonly #process: ChildProcess;
  readonly #code: string;
  /** Settles when its process is gone. */
  readonly over: Promise<void>;
  #ended = false;
  #turn: Promise<unknown> = Promise.resolve();
  #heard: Buffer[] = [];
  #size = 0;
  readonly #lines: (string | Error)[] = [];
  #waiting: (() => void) | null = null;

  private constructor(child: ChildProcess, code: string) {
    this.#process = child;
    this.#code = code;
    const over = Promise.withResolvers<void>();
    this.over = over.promise;
    child.on("exit", () => {
      this.#ended = true;
      over.resolve();
    });
    child.on("error", (e) => {
      this.#ended = true;
      this.#words(messageOf(e));
      this.#line(new Gone("the process could not be started"));
      over.resolve();
    });
    // Written to after its end, it says so by ending its output too.
    child.stdin!.on("error", () => {});
    child.stdout!.on("data", (d: Buffer) => this.#take(d));
    child.stdout!.on("close", () => this.#line(new Gone("the process ended")));
    child.stderr!.on("data", (d: Buffer) => {
      for (const line of d.toString().split("\n")) if (line.trim()) this.#words(line);
    });
  }

  /** Lays the code out, starts it and waits until its module is loaded. */
  static async start(files: Record<string, string>, config: Config, confined = true): Promise<Box> {
    const base = join(config.data, "packages");
    mkdirSync(base, { recursive: true });
    const code = mkdtempSync(join(base, "package-"));
    let box: Box | null = null;
    try {
      writeFileSync(join(code, CODE), files[CODE]!);
      copyFileSync(join(HERE, "inside.ts"), join(code, "inside.ts"));
      copyFileSync(join(HERE, "wire.ts"), join(code, "wire.ts"));
      // Where Bun itself will be found.
      writeFileSync(join(code, "bun"), "");
      libraries(code);
      readable(code);
      const bun = realpathSync(process.execPath);
      const script = [join(HERE, "confine.sh")];
      let run = ["/bin/sh", ...script, "open", code, bun];
      if (confined) {
        if (process.getuid?.() !== 0)
          throw new Error("the engine must run as root to confine package code");
        mkdirSync(SANDBOX, { recursive: true });
        const hide = [...HIDDEN, ENGINE, config.data].filter((p) => existsSync(p));
        run = [
          ...["unshare", "--mount", "--net", "--ipc", "--uts", "--propagation", "private"],
          ...["/bin/sh", ...script, "confined", code, bun],
          ...[String(uids++), String(config.packageBytes)],
          ...[...new Set(hide.map((p) => realpathSync(p)))].sort(),
        ];
      }
      const child = spawn(run[0]!, run.slice(1), {
        env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      box = new Box(child, code);
      await box.#answer({ seconds: config.pace.load });
      return box;
    } catch (e) {
      if (box !== null) {
        await box.stop();
        if (e instanceof Gone) e.message = [e.message, ...box.lastWords].join("\n");
      } else rmSync(code, { recursive: true, force: true });
      throw e;
    }
  }

  #words(line: string): void {
    this.lastWords.push(line.trimEnd().slice(0, 500));
    if (this.lastWords.length > LAST_WORDS) this.lastWords.shift();
  }
  #line(line: string | Error): void {
    this.#lines.push(line);
    this.#waiting?.();
  }
  #take(data: Buffer): void {
    for (let from = 0; from < data.length;) {
      const end = data.indexOf(10, from);
      const part = data.subarray(from, end < 0 ? data.length : end);
      this.#heard.push(part);
      this.#size += part.length;
      if (this.#size > MAX_LINE) return this.#line(new Error("a line is too long"));
      if (end < 0) return;
      this.#line(Buffer.concat(this.#heard).toString());
      this.#heard = [];
      this.#size = 0;
      from = end + 1;
    }
  }
  async #read(): Promise<Record<string, unknown>> {
    while (!this.#lines.length) await new Promise<void>((done) => (this.#waiting = done));
    this.#waiting = null;
    const line = this.#lines[0]!;
    // Its end stays: whoever asks next is told the same.
    if (line instanceof Error) throw line;
    this.#lines.shift();
    const said: unknown = JSON.parse(line);
    if (typeof said !== "object" || said === null) throw new Error("not an object");
    return said as Record<string, unknown>;
  }
  #send(message: object): void {
    if (!this.#ended) this.#process.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  async #talk(
    answers: Answers | undefined,
    notes?: Call["notes"],
  ): Promise<Record<string, unknown>> {
    for (;;) {
      const said = await this.#read();
      if ("note" in said) {
        if (Array.isArray(said.note)) notes?.(said.note);
        continue;
      }
      if (!("ask" in said)) return said;
      if (answers === undefined) throw new Gone("the process asked for what it may not");
      if (typeof said.ask !== "string" || !Array.isArray(said.args)) throw new Error("no question");
      try {
        this.#send({ value: (await answers(said.ask, said.args)) ?? null });
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        this.#send({ refused: e.message });
      }
    }
  }

  async #answer({ answers, notes, seconds }: Call): Promise<Said> {
    const clock = new AbortController();
    const late = sleep(seconds, clock.signal).then(() => {
      throw new Gone("the process did not answer in time");
    });
    let said: Record<string, unknown>;
    try {
      said = await Promise.race([this.#talk(answers, notes), late]);
    } catch (e) {
      await this.stop();
      if (e instanceof Gone || e instanceof Stopped) throw e;
      throw new Gone(`the process answered nonsense: ${messageOf(e)}`);
    } finally {
      clock.abort();
      late.catch(() => {});
    }
    if ("error" in said)
      throw new Failed(String(said.error), typeof said.said === "string" ? said.said : null);
    return said as unknown as Said;
  }

  /** One call after the other. */
  async call(method: string, args: unknown[], how: Call): Promise<Said> {
    const before = this.#turn;
    const done = Promise.withResolvers<void>();
    this.#turn = done.promise;
    await before;
    try {
      if (this.#ended) throw new Gone("the process ended");
      this.#send({ call: method, args, context: how.context ?? null });
      return await this.#answer(how);
    } finally {
      done.resolve();
    }
  }

  async stop(): Promise<void> {
    if (!this.#ended && this.#process.pid !== undefined) {
      try {
        process.kill(-this.#process.pid, "SIGKILL");
      } catch {
        // It ended by itself in between.
      }
      await this.over;
    }
    rmSync(this.#code, { recursive: true, force: true });
  }
}
