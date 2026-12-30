// Every state machine in contracts/machines is complete: nothing unreachable, no dead end, no two
// answers to one event. The broken machines below prove the check sees each of those.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { MACHINES, step, type Machine, type MachineName } from "../src/machine.ts";

const contracts = new URL("../../../contracts/", import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, contracts), "utf8");
const schema = z.fromJSONSchema(JSON.parse(text("schemas/machine.schema.json")) as never);

function problems(m: Machine): string[] {
  const read = schema.safeParse(m);
  if (!read.success) return read.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  const states = Object.keys(m.states);
  const events = Object.keys(m.events);
  const named = new Set([
    m.initial,
    ...m.transitions.flatMap((t) => [...t.from, ...(t.to ? [t.to] : [])]),
  ]);
  const used = new Set(m.transitions.map((t) => t.on));
  const found = [
    ...[...named].filter((s) => !states.includes(s)).map((s) => `unknown state ${s}`),
    ...[...used].filter((e) => !events.includes(e)).map((e) => `unknown event ${e}`),
    ...events.filter((e) => !used.has(e)).map((e) => `unused event ${e}`),
  ];
  if (found.length) return found;

  const answers = new Map<string, (string | undefined)[]>();
  const leads = new Map(states.map((s) => [s, new Set<string>()]));
  for (const t of m.transitions)
    for (const state of t.from) {
      const on = `${state} on ${t.on}`;
      answers.set(on, [...(answers.get(on) ?? []), t.when]);
      leads.get(state)!.add(t.to ?? state);
      if (!t.to && !t.do) found.push(`${on} does nothing`);
    }
  for (const [on, guards] of answers)
    if (guards.slice(0, -1).includes(undefined) || new Set(guards).size < guards.length)
      found.push(`ambiguous: ${on}`);

  const reach = (start: string): Set<string> => {
    const seen = new Set([start]);
    // A set goes on over what is added while it is gone through.
    for (const s of seen) for (const to of leads.get(s)!) seen.add(to);
    return seen;
  };
  const final = new Set(states.filter((s) => m.states[s]!.final));
  const fromStart = reach(m.initial);
  for (const s of states) {
    const on = leads.get(s)!;
    if (!fromStart.has(s)) found.push(`unreachable: ${s}`);
    if (final.has(s) && on.size) found.push(`final but left: ${s}`);
    if (!final.has(s) && ![...on].some((to) => to !== s)) found.push(`dead end: ${s}`);
    if (final.size && ![...reach(s)].some((to) => final.has(to))) found.push(`never ends: ${s}`);
  }
  return found;
}

it("every machine is one of the contracts, and every contract is used", () => {
  const files = readdirSync(new URL("machines/", contracts));
  expect(Object.keys(MACHINES).sort()).toEqual(files.map((f) => f.replace(".json", "")).sort());
});
it.each(Object.entries(MACHINES))("%s is complete", (_, m) => {
  expect(problems(m)).toEqual([]);
});

const upload = structuredClone(MACHINES.upload);
const all = upload.transitions;
it.each([
  ["unused event LINK_UP", { transitions: all.slice(1) }],
  ["unused event ERROR", { initial: "uploading", transitions: all.toSpliced(2, 1) }],
  ["unknown state nowhere", { initial: "nowhere" }],
  [
    "ambiguous: buffered on LINK_UP",
    { transitions: [...all, { from: ["buffered"], on: "LINK_UP", to: "stored" }] },
  ],
  [
    "final but left: stored",
    { transitions: [...all, { from: ["stored"], on: "ERROR", to: "buffered" }] },
  ],
  ["unreachable: lost", { states: { ...upload.states, lost: { label: "丢失", meaning: "x" } } }],
  [
    "never ends: buffered",
    { transitions: all.map((t) => (t.on === "CONFIRMED" ? { ...t, to: "buffered" } : t)) },
  ],
  ["Unrecognized key", { colour: "red" }],
] as [string, object][])("an incomplete machine is refused: %s", (problem, edit) => {
  expect(problems({ ...upload, ...edit }).join("\n")).toContain(problem);
});

describe("an order", () => {
  it("is never sent again without a new signature", () => {
    const { transitions } = MACHINES.order;
    const sending = transitions.filter((t) => t.do?.includes("sendRequest"));
    expect(transitions.filter((t) => t.to === "recorded")).toEqual(sending);
    expect(sending).toMatchObject([
      { from: ["waiting", "resign"], on: "SIGNED", when: "acceptable" },
    ]);
  });
});

// How the pages move. Every state with every event: what is not in a table changes nothing.
const FLOWS: Partial<Record<MachineName, Record<string, Record<string, string>>>> = {
  appStart: {
    asking: {
      "ANSWERED pageNamed": "shown",
      "ANSWERED workWaits": "shown",
      ANSWERED: "leading openOverview",
      SIGNED_OUT: "door openDoor",
      NO_ANSWER: "unreachable",
    },
    leading: { ARRIVED: "shown", SIGNED_OUT: "door openDoor" },
    shown: { SIGNED_OUT: "door openDoor" },
    door: { SIGNED_IN: "asking" },
    unreachable: {
      "ANSWERED pageNamed": "shown",
      "ANSWERED workWaits": "shown",
      ANSWERED: "leading openOverview",
      SIGNED_OUT: "door openDoor",
      AGAIN: "asking ask",
    },
  },
  pageMove: {
    still: {
      "OPENED browserDrewIt": "switching",
      OPENED: "forward",
      "WENT_BACK browserDrewIt": "switching",
      WENT_BACK: "back",
      SWITCHED: "switching",
      REPLACED: "switching",
      PRESSED_HERE: "still scrollToTop",
    },
    // Whoever is quicker than the page is followed.
    ...Object.fromEntries(
      ["forward", "back", "switching"].map((s) => [
        s,
        {
          "OPENED browserDrewIt": "switching",
          OPENED: "forward",
          "WENT_BACK browserDrewIt": "switching",
          WENT_BACK: "back",
          SWITCHED: "switching",
          REPLACED: "switching",
          ARRIVED: "still",
        },
      ]),
    ),
  },
  sheet: {
    closed: { ASKED: "open" },
    open: { DROPPED: "closing", "PUT_AWAY mayClose": "open tellPage" },
    closing: { ASKED: "open", DOWN: "closed letGo" },
  },
  newVersion: {
    current: { FOUND: "found", "PAGE_GONE notJustLoaded": "loading loadAnew" },
    found: {
      MOVED: "loading loadAnew",
      "PAGE_GONE notJustLoaded": "loading loadAnew",
    },
    loading: {},
  },
  // It is gone before a key is typed or opened, whatever it was doing; one that hung waits for a tap.
  strategyView: {
    closed: { "SHOW keyOpen": "aside", "SHOW hungBefore": "held", SHOW: "opening load" },
    opening: {
      READY: "starting handOver",
      SILENT: "failed remove",
      KEY: "aside remove",
      LEAVE: "closed remove",
    },
    starting: {
      ANSWERED: "running",
      READY: "failed remove",
      SILENT: "failed remove",
      KEY: "aside remove",
      LEAVE: "closed remove",
    },
    running: {
      READY: "failed remove",
      SILENT: "failed remove",
      KEY: "aside remove",
      LEAVE: "closed remove",
    },
    held: { "OPEN keyOpen": "aside", OPEN: "opening load", LEAVE: "closed remove" },
    failed: { "OPEN keyOpen": "aside", OPEN: "opening load", LEAVE: "closed remove" },
    aside: { "OPEN keyOpen": "aside", OPEN: "opening load", LEAVE: "closed remove" },
  },
};
it.each(Object.entries(FLOWS))("%s answers every event in every state", (name, table) => {
  const m = MACHINES[name as MachineName];
  expect(Object.keys(table)).toEqual(Object.keys(m.states));
  const guards = new Set(m.transitions.flatMap((t) => t.when ?? []));
  for (const state of Object.keys(m.states))
    for (const event of Object.keys(m.events))
      for (const guard of [undefined, ...guards]) {
        const got = step(name as MachineName, state, event, guard ? { [guard]: true } : {});
        const want = table[state]![`${event} ${guard}`] ?? table[state]![event];
        expect(got && [got.state, ...got.effects].join(" "), `${state} ${event} ${guard}`).toBe(
          want ?? null,
        );
      }
});
