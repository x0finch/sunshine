// Which list of the strategies page a strategy belongs on, by what runs of it as the supervisor
// stored it (contracts/strategy_lifecycle.json). A version waiting for a human's approval is
// shown on the approvals page only, so a strategy whose only standing is such a request is on
// neither list.
import { live, type Lifecycle } from "./lifecycle";
import { SIGNED_FOR_MS } from "./registration";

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

/**
 * Whether the human's take-off of the strategy's live version was sent and the signer has not
 * yet applied it: its 下线 waits rather than offering a second disable of the same version. One
 * the signer never answered stops waiting when its signature expires.
 */
export function takingOff(
  s: {
    approvedManifest: string | null;
    registration?: {
      action: "enable" | "disable";
      manifest: string;
      submittedAt: string;
      decision: { status: string } | null;
    } | null;
  },
  now: number = Date.now(),
): boolean {
  const r = s.registration;
  if (r == null || r.action !== "disable" || r.manifest !== s.approvedManifest) return false;
  if (r.decision !== null) return r.decision.status === "held";
  return now - Date.parse(r.submittedAt) < SIGNED_FOR_MS;
}

/**
 * A data source's take-off while the supervisor holds it: the request an undo names and the
 * seconds left to undo it. A strategy's take-off is held by the signer and undone in Telegram.
 */
export function takeOffHeld(
  s: {
    source?: boolean;
    approvedManifest: string | null;
    registration?: {
      action: "enable" | "disable";
      manifest: string;
      submittedAt: string;
      decision: { status: string; hold_ends?: string } | null;
      request?: string;
    } | null;
  },
  now: number = Date.now(),
): { request: string; left: number } | null {
  const r = s.registration;
  if (s.source !== true || r == null || r.request === undefined || !takingOff(s, now)) return null;
  if (r.decision?.status !== "held" || r.decision.hold_ends === undefined) return null;
  const left = Math.ceil((Date.parse(r.decision.hold_ends) - now) / 1000);
  return left > 0 ? { request: r.request, left } : null;
}
