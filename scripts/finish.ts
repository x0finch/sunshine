// Keeps an agent from stopping on code that does not pass. Claude Code calls it (`.claude/settings.json`)
// with the event on stdin:
//
//   begin  the owner wrote: remembers the code as it stands, unless this session already has it
//   check  the agent is about to stop: what changed since is checked, and it goes on where that fails
//
// The engine's tests and the drills take too long for this and are CI's.

import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type HookEvent = { session_id: string; background_tasks?: unknown[] };
/** `settled` is the code, as a git tree, that passed or that the agent was let go with. */
type State = { settled: string; failures: number };

const root = join(import.meta.dirname, "..");
const triesBeforeLettingGo = 3;
const isCode = /\.(ts|tsx|css|html|sql|json|jsonc)$/;
const testsOf: [RegExp, string][] = [
  [/^(packages\/shared|contracts|scripts)\//, "shared"],
  [/^packages\/signing\//, "signing"],
  [/^packages\/strategy\//, "strategy"],
  [/^apps\/console\//, "console"],
  [/^apps\/api\//, "api"],
];

const event: HookEvent = JSON.parse(readFileSync(0, "utf8"));
const stateFile = join(tmpdir(), `sunshine-finish-${event.session_id}.json`);
const read = (): State | undefined =>
  existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : undefined;
const write = (state: State) => writeFileSync(stateFile, JSON.stringify(state));

function git(args: string[], env: NodeJS.ProcessEnv = {}): string {
  const options = { cwd: root, encoding: "utf8", env: { ...process.env, ...env } } as const;
  return execFileSync("git", args, options).trim();
}

/** Everything git would keep of the folder as it is now, committed or not, without staging any of it. */
function treeNow(): string {
  const index = join(tmpdir(), `sunshine-finish-${event.session_id}.index`);
  const own = git(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (existsSync(own)) copyFileSync(own, index);
  try {
    git(["add", "--all"], { GIT_INDEX_FILE: index });
    return git(["write-tree"], { GIT_INDEX_FILE: index });
  } finally {
    rmSync(index, { force: true });
  }
}

/** What a command says when it fails, or nothing. */
function failureOf(command: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const options = { cwd: root, maxBuffer: 64 * 1024 * 1024 };
    execFile(command, args, options, (error, stdout, stderr) => {
      if (!error) return resolve(undefined);
      const said = `${stdout}\n${stderr}`.trim() || error.message;
      resolve(`$ ${[command, ...args].join(" ")}\n${said.slice(-3000)}`);
    });
  });
}

async function failuresOf(changed: string[]): Promise<string[]> {
  if (!existsSync(join(root, "node_modules"))) {
    const failure = await failureOf("bun", ["install", "--frozen-lockfile"]);
    if (failure) return [failure];
  }
  const tested = testsOf.filter(([path]) => changed.some((file) => path.test(file)));
  const results = await Promise.all([
    failureOf("bunx", ["vp", "check"]),
    ...tested.map(([, name]) => failureOf("bun", ["run", "--filter", `@sunshine/${name}`, "test"])),
  ]);
  return results.filter((failure) => failure !== undefined);
}

function goOn(reason: string) {
  console.log(JSON.stringify({ decision: "block", reason }));
}

const moments: Record<string, () => void | Promise<void>> = {
  begin() {
    write({ settled: read()?.settled ?? treeNow(), failures: 0 });
  },

  async check() {
    // It is not done but waiting, and comes by here again.
    if (event.background_tasks?.length) return;
    const now = treeNow();
    const state = read();
    if (!state) return write({ settled: now, failures: 0 });

    const changed = git(["diff", "--name-only", state.settled, now]).split("\n");
    const code = changed.filter((file) => isCode.test(file));
    const failures = code.length ? await failuresOf(code) : [];
    if (!failures.length) return write({ settled: now, failures: 0 });

    const said = failures.join("\n\n");
    if (state.failures + 1 < triesBeforeLettingGo) {
      write({ ...state, failures: state.failures + 1 });
      return goOn(`What you changed does not pass yet. Put it right before you stop.\n\n${said}`);
    }
    write({ settled: now, failures: 0 });
    goOn(
      `This is the last of ${triesBeforeLettingGo} tries and it still does not pass. Change nothing ` +
        `more: tell the owner plainly that it is not done, and what fails.\n\n${said}`,
    );
  },
};

const name = process.argv[2] ?? "";
const moment = moments[name];
if (!moment) throw new Error(`finish.ts knows no "${name}": ${Object.keys(moments).join(", ")}`);
await moment();
