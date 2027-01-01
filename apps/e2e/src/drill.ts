// What every file of drills starts from: the whole system, the owner on a phone, an agent, and as
// much of a day's work done as the file needs.
import { mkdirSync } from "node:fs";
import { basename } from "node:path";
import type { Browser } from "playwright";
import { afterAll, afterEach, beforeAll, expect, it } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { Agent, example, launch, Person, PHONE, type Known } from "./people.ts";
import { Stack, type Saved } from "./stack.ts";

const SHOTS = process.env.SHOTS;
/** What comes by a cron within the hour comes every so many minutes: a version that only says how
 * often is another version. A drill does not wait for it: what it waits for the package does when
 * something happens (eager) or when it starts. */
const quickly = (a: object, every: number): object => {
  const act = a as Record<string, unknown>;
  const often = typeof act.cron === "string" && act.cron.split(" ")[1] === "*";
  return often ? { ...act, cron: every === 1 ? "* * * * *" : `*/${every} * * * *` } : act;
};
export const fast =
  (every: number, more: object = {}) =>
  (m: { actions: Record<string, object> }) => ({
    ...m,
    ...more,
    actions: Object.fromEntries(
      Object.entries(m.actions).map(([name, a]) => [name, quickly(a, every)]),
    ),
  });
/** Buttons on its own page. A strategy has none there, for what the owner does is in the menu; a page
 * may ask all the same, and the drills hold the platform to what it does with that. */
const ASKS = `
<div class="actions">
  <button id="half">平一半</button>
  <button id="all" class="danger">全部平仓</button>
</div>
<script>
  document.getElementById("half").addEventListener("click", () => sunshine.dispatch("close", { share: 50 }));
  document.getElementById("all").addEventListener("click", () => sunshine.dispatch("close", { share: 100 }));
</script>
`;
/** A trader that looks for the next chance at once, after whatever happens, so a drill never waits
 * for an order. */
export const eager = (more: object = {}, every = 1): Record<string, string> => {
  const files = example("call-buyer", fast(every, more));
  const quiet = "ctx.now.getTime() < state.quietUntil";
  const atStart = 'if (action.type === "start") await go("look", { type: "look" });';
  for (const part of [quiet, atStart]) expect(files["strategy.ts"]).toContain(part);
  const page = files["page.html"]! + ASKS;
  const code = files["strategy.ts"]!.replaceAll(quiet, "false");
  const always = code.replace(
    atStart,
    'if (action.type !== "look") await go("look", { type: "look" });',
  );
  return { ...files, "page.html": page, "strategy.ts": always };
};

/** Seconds that are let pass on the system's clocks (`Stack.later`), not waited for: longer than the
 * console takes the engine's silence for, and longer than an exchange takes a signature for with what
 * the engine adds to be sure. */
export const SILENT = 31;
export const STALE = 40;

export class Drill {
  s!: Stack;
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
  /** Another phone the owner is signed in on, without his passkey. */
  async another(how = PHONE): Promise<Person> {
    const p = await this.open(how);
    await p.page.context().addCookies(await this.owner.page.context().cookies());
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
  /** Both keys in the library. */
  async ready(): Promise<void> {
    await this.owner.addKey("交易", "手机下单");
    await this.owner.addKey("只读", "日常查询");
  }
  /** The eager trader running. */
  async trading(): Promise<void> {
    await this.ready();
    await this.agent.submit(eager(), "波动率低时买看涨期权");
    await this.owner.approve("call-buyer@1", "手机下单");
  }
  /** The same, holding what it bought. */
  async holding(): Promise<void> {
    await this.trading();
    await this.owner.sign(await this.next());
    await this.owner.status("已成交");
  }
  /** A strategy that watches as well, and a version that waits for approval. */
  async busy(): Promise<void> {
    await this.trading();
    await this.agent.submit(example("vol-watch", fast(2)), "监控 BTC 期权波动率");
    await this.owner.approve("vol-watch@1");
    await this.owner.sign(await this.next());
    await this.owner.status("已成交");
    await this.agent.submit(eager({}, 2), "慢一点再看机会", "call-buyer@1");
  }
}

/** What a failed drill says, and how a file ends: with no complaint of a browser it did not expect. */
function ends(d: Drill): void {
  afterEach(async (t) => {
    if (t.task.result?.state !== "fail") return;
    // What needs no answer of the page comes first: a page that is held up gives no picture and no
    // words, and that it gives none is then all that says so.
    console.log(
      d.owner.page.url(),
      d.owner.errors.slice(-5),
      d.owner.toasts.slice(-5),
      d.s.log("engine").slice(-3000),
    );
    const said = await d.owner.page
      .locator("body")
      .ariaSnapshot({ timeout: 5000 })
      .catch((e: Error) => `the page does not say: ${e.message.split("\n")[0]}`);
    console.log(said.slice(0, 6000));
    // By its file: several run on one machine and leave their pictures in one place.
    const file = basename(t.task.file.name, ".test.ts");
    await d
      .shot(d.owner, `failed-${file}`)
      .catch((e: Error) => console.log(`no picture: ${e.message}`));
    // What it held back would hold up every drill after it.
    await d.owner.page.unrouteAll({ behavior: "ignoreErrors" });
  });
  afterAll(async () => {
    const unexpected = d.people
      .flatMap((p) => p.errors)
      // A server the drill took away answers without what a page of another site needs.
      .filter(
        (e) =>
          !/status of (401|403|404|409|5\d\d)|CORS policy|ERR_FAILED|ERR_INTERNET_DISCONNECTED/.test(
            e,
          ),
      );
    await d.browser?.close();
    await d.s.stop();
    expect(unexpected).toEqual([]);
  });
}

/** How far a day's work has come where a file of drills begins. */
export type Stage = "fresh" | "trading" | "holding" | "busy";
/** What was left at a stage for files that only look: the system, its owner and its agent. */
export interface Left {
  system: Saved;
  owner: Known;
  agent: string;
}
/** Where `src/build.ts` says what it left, by stage. */
export const LEFT = "SUNSHINE_LEFT";

/**
 * For drills of what a page shows and how it moves: the pages and the Worker, on what the whole
 * system left at that stage (`src/build.ts` prepares it once for all such files). There is no engine
 * and no exchange here, so nothing is signed, approved or commanded: a drill of that takes `drill`.
 */
export function pages(stage: Stage): Drill {
  const d = new Drill();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  beforeAll(async () => {
    const all = JSON.parse(readFileSync(process.env[LEFT]!, "utf8")) as Record<Stage, Left>;
    const left = all[stage];
    if (!left) throw new Error(`nothing was left at "${stage}": is it named in a file that runs?`);
    d.s = new Stack(undefined, left.system);
    await d.s.resume(left.system);
    d.browser = await launch(d.s);
    d.owner = await d.open();
    await d.owner.become(left.owner);
    d.agent = new Agent(left.agent);
  });
  ends(d);
  return d;
}

/** Starts it before a file's drills and ends it after them. */
export function drill(
  prepare: (d: Drill) => Promise<void> = async () => {},
  /** What its database holds from before, as SQL. */
  before?: () => Promise<string>,
): Drill {
  const d = new Drill();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  beforeAll(async () => {
    d.s = new Stack();
    await d.s.start(await before?.());
    d.browser = await launch(d.s);
    d.owner = await d.open();
    await d.owner.setUp(d.s);
    d.s.startEngine();
    d.agent = new Agent(await d.owner.addAgent("claude"));
    await prepare(d);
  });
  ends(d);
  return d;
}

/** The last drill of a file that signs orders. */
export const everyFillWasSigned = (d: Drill, atLeast: number): void =>
  it("every fill has one signature of the owner behind it", async () => {
    const orders = await d.owner.page.evaluate(async () => {
      const list = (await (await fetch("/api/orders")).json()) as { id: string; state: string }[];
      const filled = list.filter((o) => o.state === "filled");
      return Promise.all(
        filled.map(async (o) =>
          (
            (await (await fetch(`/api/orders/${o.id}`)).json()) as { steps: { event: string }[] }
          ).steps.map((t) => t.event),
        ),
      );
    });
    expect(orders.length).toBeGreaterThanOrEqual(atLeast);
    for (const events of orders) {
      const [signed, sent] = ["SIGNED", "FILL_FOUND"].map(
        (e) => events.filter((x) => x === e).length,
      );
      expect(sent).toBe(1);
      // A second signature only after the engine had made sure the first came to nothing.
      expect(signed).toBe(1 + events.filter((x) => x === "NOT_FOUND" || x === "REFUSED").length);
    }
  });
