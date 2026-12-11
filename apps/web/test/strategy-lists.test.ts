// The strategies page lists a strategy under 运行中 or 已保存 by its state; a version that only
// waits for a human's approval is shown on the approvals page and on neither list.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { strategyList } from "../src/lib/strategy-lists";
import type { StateId } from "../src/lib/strategy-state";

interface Case {
  name: string;
  state: StateId;
  runs: boolean;
  facts: { approved: string | null };
}
const cases: Case[] = JSON.parse(
  readFileSync(new URL("../../../contracts/vectors/strategy_state.json", import.meta.url), "utf8"),
).cases;
const listed = (c: Case) =>
  strategyList({ state: { state: c.state }, approvedManifest: c.facts.approved });

describe("the strategies page's lists", () => {
  it.each(cases.filter((c) => c.runs).map((c) => [c.name, c] as const))(
    "lists a strategy the service runs under 运行中: %s",
    (_, c) => expect(listed(c)).toBe("running"),
  );

  it("keeps an approval the signer or the supervisor has not caught up with under 运行中", () => {
    const catchingUp = cases.filter((c) => !c.runs && listed(c) === "running");
    expect(catchingUp.map((c) => c.state).sort()).toEqual(["held", "running"]);
  });

  it("lists nowhere a strategy that only asks for its first version to be enabled", () => {
    const first = cases.filter((c) => c.state === "enable_requested" && c.facts.approved === null);
    expect(first.length).toBeGreaterThan(0);
    for (const c of first) expect(listed(c)).toBeNull();
  });

  it("lists under 已保存 every other strategy that runs nothing", () => {
    const rest = cases.filter(
      (c) => !c.runs && !["held", "running"].includes(c.state) && listed(c) !== null,
    );
    expect(new Set(rest.map((c) => c.state))).toEqual(
      new Set(["draft", "taken_off", "refused", "enable_requested"]),
    );
    for (const c of rest) expect(listed(c)).toBe("saved");
  });
});
