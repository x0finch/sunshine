// What every file of drills starts from: the whole system, the owner on a phone, an agent, and as
// much of a day's work done as the file needs.
import { mkdirSync } from "node:fs";
import type { Browser } from "playwright";
import { afterAll, afterEach, beforeAll, expect } from "vite-plus/test";
import { Agent, example, launch, Person, PHONE } from "./people.ts";
import { Stack } from "./stack.ts";

const SHOTS = process.env.SHOTS;
export const fast =
  (every: number, more: object = {}) =>
  (m: object) => ({ ...m, every, ...more });
/** A trader that looks for the next chance at once, so a drill never waits for an order. */
export const eager = (more: object = {}): Record<string, string> => {
  const files = example("call-buyer", fast(1, more));
  const quiet = 'ctx.memory.get("quiet_until", 0)';
  expect(files["strategy.py"]).toContain(quiet);
  return { ...files, "strategy.py": files["strategy.py"]!.replaceAll(quiet, "0") };
};

export class Drill {
  s = new Stack();
  browser!: Browser;
  owner!: Person;
  agent!: Agent;
  /** Everyone whose browser must end without a complaint. */
  readonly people: Person[] = [];

  async open(how = PHONE): Promise<Person> {
    const p = await Person.open(this.browser, how);
    this.people.push(p);
    return p;
  }
  async shot(p: Person, name: string): Promise<void> {
    if (SHOTS) await p.page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
  /** The newest order waiting for a signature. */
  async next(): Promise<string> {
    await this.owner.go("/orders");
    const row = this.owner.page.getByRole("link", { name: /#\d{4,}/ }).first();
    await row.waitFor({ timeout: 60_000 });
    return /#(\d+)/.exec((await row.textContent())!)![1]!;
  }
  /** The venue approved and both keys in the library. */
  async ready(): Promise<void> {
    await this.agent.submit(example("okx"), "OKX 交易所包，只支持期权");
    await this.owner.approve("okx@1");
    await this.owner.addKey("交易", "手机下单");
    await this.owner.addKey("只读", "日常查询");
  }
  /** The eager trader running. */
  async trading(): Promise<void> {
    await this.ready();
    await this.agent.submit(eager(), "波动率低时买看涨期权");
    await this.owner.approve("call-buyer@1", "手机下单");
  }
}

/** Starts it before a file's drills and ends it after them. */
export function drill(prepare: (d: Drill) => Promise<void> = async () => {}): Drill {
  const d = new Drill();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  beforeAll(async () => {
    await d.s.start();
    d.browser = await launch(d.s);
    d.owner = await d.open();
    await d.owner.setUp(d.s);
    d.s.startEngine();
    d.agent = new Agent(await d.owner.addAgent("claude"));
    await prepare(d);
  });
  afterEach(async (t) => {
    if (t.task.result?.state !== "fail") return;
    await d.shot(d.owner, "failed");
    const page = await d.owner.page.locator("body").ariaSnapshot();
    console.log(
      page.slice(0, 6000),
      d.owner.page.url(),
      d.owner.errors.slice(-5),
      d.s.log("engine").slice(-3000),
    );
  });
  afterAll(async () => {
    const unexpected = d.people
      .flatMap((p) => p.errors)
      // A server the drill took away answers without what a page of another site needs.
      .filter((e) => !/status of (401|403|404|409|5\d\d)|CORS policy|ERR_FAILED/.test(e));
    await d.browser?.close();
    await d.s.stop();
    expect(unexpected).toEqual([]);
  });
  return d;
}
