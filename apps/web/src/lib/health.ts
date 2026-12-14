// The line at the foot of the navigation: what the signer last published about the state it is
// in (`signer_status`, written when its state changes). It is not a heartbeat: a signer that has
// stopped keeps its last word. The engine keeps no state of its own since #86, so it has no line.
import type { SignerState } from "@sunshine/signer/contracts";
import definition from "../../../../contracts/signer_states.json";

export type HealthTone = "ok" | "warn" | "bad";

export interface HealthLine {
  name: "签名机";
  word: string;
  tone: HealthTone;
}

/** Each of the signer's states by its one label (contracts/signer_states.json). */
export const SIGNER_LABEL = Object.fromEntries(
  definition.states.map((s) => [s.id, s.label]),
) as Record<SignerState, string>;

const TONE: Record<SignerState, HealthTone> = { normal: "ok", tighten_only: "warn", halted: "bad" };

export function healthLines(r: { signer: { state: string } | null }): HealthLine[] {
  // A signer that never published has no line: the console does not know its state.
  if (r.signer === null) return [];
  const state = r.signer.state as SignerState;
  // A state this console does not know yet shows as written.
  if (!(state in TONE)) return [{ name: "签名机", word: r.signer.state, tone: "warn" }];
  return [{ name: "签名机", word: SIGNER_LABEL[state], tone: TONE[state] }];
}
