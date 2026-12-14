// Which list of the strategies page a strategy belongs on, by what runs of it as the supervisor
// stored it (contracts/strategy_lifecycle.json). A version waiting for a human's approval is
// shown on the approvals page only, so a strategy whose only standing is such a request is on
// neither list.
import { live, type Lifecycle } from "./lifecycle";

export type StrategyList = "running" | "saved";

export function strategyList(s: {
  state: Lifecycle;
  approvedManifest: string | null;
  asked?: boolean;
}): StrategyList | null {
  if (live(s.state)) return "running";
  if (s.asked === true && s.approvedManifest === null) return null;
  return "saved";
}
