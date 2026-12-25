// Ends an engine that hangs. The machine starts one that ended again, but takes one that hangs for
// one that runs.
import { join } from "node:path";
import { logger } from "./util.ts";

const log = logger("engine.watchdog");

/** Left by the watchdog, so that the engine started next can say what happened. */
export const markOf = (data: string): string => join(data, "stuck");

// A process of its own, for nothing inside one that hangs can be relied on, and a shell, for it takes
// a fraction of the memory of a second Bun.
const SCRIPT = `
while :; do
  read -r -t "$2" _
  s=$?
  [ "$s" = 0 ] && continue
  # Above 128 it waited in vain; else the engine ended by itself.
  [ "$s" -gt 128 ] || exit 0
  echo "the engine hangs: nothing heard of it in $2 seconds" >&2
  : > "$3"
  exec kill -KILL "$1"
done`;

/** Returns what is to be called again within so many seconds, each time. */
export function watch(seconds: number, mark: string): () => void {
  const dog = Bun.spawn(
    ["bash", "-c", SCRIPT, "watchdog", String(process.pid), String(seconds), mark],
    { stdin: "pipe", stdout: "ignore", stderr: "inherit", env: { PATH: process.env.PATH } },
  );
  dog.unref();
  void dog.exited.then(() =>
    log.error("the watchdog is gone; nothing ends the engine if it hangs"),
  );
  return () => {
    if (dog.exitCode !== null || dog.signalCode !== null) return;
    void dog.stdin.write("\n");
    void dog.stdin.flush();
  };
}
