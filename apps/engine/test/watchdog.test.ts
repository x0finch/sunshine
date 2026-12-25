// An engine that hangs is ended, so that the machine starts it again, and the owner is told.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { play } from "./stage.ts";

/** A program watched for a second that then does this; whether it was ended for hanging. */
async function runs(what: string): Promise<{ killed: boolean; marked: boolean }> {
  const mark = join(mkdtempSync(join(tmpdir(), "watchdog-")), "stuck");
  const code = `
    import { watch } from "${import.meta.dirname}/../src/watchdog.ts";
    const alive = watch(1, ${JSON.stringify(mark)});
    ${what}`;
  const p = Bun.spawn([process.execPath, "-e", code], { stdout: "ignore", stderr: "ignore" });
  await p.exited;
  return { killed: p.signalCode === "SIGKILL", marked: existsSync(mark) };
}

const BEATS = "setInterval(alive, 200);";
test.each([
  ["one busy for ever is ended", `${BEATS} setTimeout(() => { for (;;); }, 500);`, true],
  ["one that waits for what never comes is ended", "alive(); setInterval(() => {}, 1000);", true],
  ["one that goes on is left alone", `${BEATS} setTimeout(() => process.exit(0), 3000);`, false],
  ["one that ends by itself is not taken for hanging", "alive(); process.exit(0);", false],
])("%s", async (_, what, ended) => {
  expect(await runs(what)).toEqual({ killed: ended, marked: ended });
});

play("the engine started after one that hung tells the owner, once", async (s) => {
  writeFileSync(join(s.config.prepare(), "stuck"), "");
  await s.up();
  await s.told("引擎卡死，已经自动重启");
  await s.crash();
  await s.up();
  await Bun.sleep(500);
  expect(s.front.said).toHaveLength(1);
});

play("the engine gives a sign of life on every round, the console out of reach too", async (s) => {
  await s.up();
  let signs = 0;
  s.engine.turned = () => {
    signs++;
  };
  await s.until(() => signs > 3);
  s.front.down = true;
  signs = 0;
  await s.until(() => signs > 1);
});
