// Before any file of drills: the pages are built once for all of them, and the whole system is taken
// through a day's work once, leaving what it holds at each stage that a file of `pages` begins from.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Drill, eager, fast, LEFT, type Left, type Stage } from "./drill.ts";
import { Agent, example, launch } from "./people.ts";
import { Stack } from "./stack.ts";

const TESTS = fileURLToPath(new URL("../test/", import.meta.url).href);
/** The stages, in the order a day reaches them. */
const STAGES: Stage[] = ["fresh", "trading", "holding", "busy"];

/** The stages that the files about to run begin from: those named on the command line, or all. */
function wanted(): Stage[] {
  const named = process.argv.filter((a) => a.endsWith(".test.ts")).map((a) => a.split("/").at(-1)!);
  const files = named.length ? named : readdirSync(TESTS).filter((f) => f.endsWith(".test.ts"));
  const begun = files.flatMap((f) => {
    const stage = /\bpages\("(\w+)"\)/.exec(readFileSync(join(TESTS, f), "utf8"))?.[1];
    return stage ? [stage as Stage] : [];
  });
  return STAGES.filter((s) => begun.includes(s));
}

export default async function prepare(): Promise<(() => void) | void> {
  new Stack().build();
  const stages = wanted();
  if (!stages.length) return;
  const last = stages.at(-1)!;
  const dir = mkdtempSync(join(tmpdir(), "sunshine-left-"));
  const d = new Drill();
  d.s = new Stack();
  await d.s.start();
  d.browser = await launch(d.s);
  d.owner = await d.open();
  await d.owner.setUp(d.s);
  d.s.startEngine();
  const credential = await d.owner.addAgent("claude");
  d.agent = new Agent(credential);
  const left: Partial<Record<Stage, Left>> = {};
  /** What a day's work does between one stage and the next. */
  const reach: Record<Stage, () => Promise<void>> = {
    fresh: async () => {},
    trading: async () => {
      await d.trading();
      // Its first order is what a file that begins here finds waiting.
      await d.next();
    },
    holding: async () => {
      await d.owner.sign(await d.next());
      await d.owner.status("已成交");
    },
    busy: async () => {
      await d.agent.submit(example("vol-watch", fast(2)), "监控 BTC 期权波动率");
      await d.owner.approve("vol-watch@1");
      await d.agent.submit(eager({}, 2), "慢一点再看机会", "call-buyer@1");
    },
  };
  for (const stage of STAGES.slice(0, STAGES.indexOf(last) + 1)) {
    await reach[stage]();
    if (!stages.includes(stage)) continue;
    const owner = await d.owner.known();
    const system = await d.s.save(join(dir, stage));
    left[stage] = { system, owner, agent: credential };
  }
  await d.browser.close();
  await d.s.stop();
  const file = join(dir, "left.json");
  writeFileSync(file, JSON.stringify(left));
  process.env[LEFT] = file;
  return () => rmSync(dir, { recursive: true, force: true });
}
