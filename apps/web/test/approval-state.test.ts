// The console's derivation of an approval's state reproduces every shared vector, moves only
// along the contract's transitions, and shows each state by the one label the contract gives it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import {
  LABEL,
  deriveApproval,
  todo,
  type ApprovalFacts,
  type ApprovalId,
} from "../src/lib/approval-state";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/${path}`, import.meta.url), "utf8"));
const definition = read("approval_states.json");
const cases: {
  name: string;
  facts: ApprovalFacts;
  state: ApprovalId;
  left?: number;
  line?: string;
}[] = read("vectors/approval_state.json").cases;

describe("an approval's state", () => {
  it.each(cases)("$name", (c) => {
    const want = {
      state: c.state,
      ...(c.left === undefined ? {} : { left: c.left }),
      ...(c.line === undefined ? {} : { line: c.line }),
    };
    expect(deriveApproval(c.facts)).toEqual(want);
  });

  it("reaches every state, each shown by its contract label and in its section", () => {
    const ids = definition.states.map((s: { id: string }) => s.id);
    expect(new Set(cases.map((c) => c.state))).toEqual(new Set(ids));
    for (const s of definition.states) {
      expect(LABEL[s.id as ApprovalId]).toBe(s.label);
      const sample = cases.find((c) => c.state === s.id)!;
      expect(todo(deriveApproval(sample.facts))).toBe(s.section === "todo");
    }
  });

  it("moves only along the contract's transitions, and never out of a final state", () => {
    const allowed = new Set(
      definition.transitions.map((t: { from: string; to: string }) => `${t.from}>${t.to}`),
    );
    // One approval as the facts grow: asked, signed and held, then each way it can end.
    const asked: ApprovalFacts = {
      rejected: false,
      signed: false,
      signer: null,
      hold_ends: null,
      closed: null,
      now: "2026-12-14T09:00:00Z",
    };
    const held = {
      ...asked,
      signed: true,
      signer: "holding" as const,
      hold_ends: "2026-12-14T09:00:10Z",
    };
    const paths: ApprovalFacts[][] = [
      [asked, held, { ...held, now: "2026-12-14T09:00:11Z" }],
      [asked, held, { ...held, signer: "released" }],
      [asked, held, { ...held, signer: "undone" }],
      [asked, held, { ...held, signer: "refused" }],
      [asked, { ...asked, rejected: true }],
      [asked, { ...asked, closed: { by: "superseded", version: 2 } }],
      [asked, { ...asked, closed: { by: "expired" } }],
    ];
    for (const path of paths) {
      const states = path.map((f) => deriveApproval(f).state);
      for (let i = 1; i < states.length; i++) {
        expect(allowed.has(`${states[i - 1]}>${states[i]}`)).toBe(true);
      }
      // A final state stays itself when a newer version comes later.
      const later = { ...path.at(-1)!, closed: { by: "superseded" as const, version: 9 } };
      expect(deriveApproval(later).state).toBe(states.at(-1));
    }
  });
});
