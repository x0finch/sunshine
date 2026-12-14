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
  for (const c of cases) {
    it(c.name, () => {
      const got = deriveApproval(c.facts);
      expect(got.state).toBe(c.state);
      if (c.left !== undefined) expect(got).toMatchObject({ left: c.left });
      if (c.line !== undefined) expect(got).toMatchObject({ line: c.line });
    });
  }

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
      // What a final state becomes when a newer version comes later: itself.
      const last = path.at(-1)!;
      const later = { ...last, closed: { by: "superseded" as const, version: 9 } };
      if (states.at(-1) !== "waiting" && states.at(-1) !== "holding") {
        expect(deriveApproval(later).state).toBe(states.at(-1));
      }
    }
  });
});
