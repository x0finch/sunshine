// The line at the foot of the navigation: what the signer last published about the state it is
// in (`signer_status`, written when its state changes). It is not a heartbeat: a signer that has
// stopped keeps its last word. The engine keeps no state of its own since #86, so it has no line.
export type HealthTone = "ok" | "warn" | "bad";

export interface HealthLine {
  name: "签名机";
  word: string;
  tone: HealthTone;
}

const SIGNER: Record<string, [string, HealthTone]> = {
  normal: ["正常", "ok"],
  tighten_only: ["只减仓", "warn"],
  halted: ["已停机", "bad"],
};

export function healthLines(r: { signer: { state: string } | null }): HealthLine[] {
  // A signer that never published has no line: the console does not know its state.
  if (r.signer === null) return [];
  const [word, tone] = SIGNER[r.signer.state] ?? [r.signer.state, "warn"];
  return [{ name: "签名机", word, tone }];
}
