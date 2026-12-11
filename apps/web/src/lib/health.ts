// The two lines at the foot of the navigation. Each says what its component last published
// about the state it is in; neither is a heartbeat: a component that has stopped keeps its
// last word. The signer writes `signer_status` when its state changes; the engine's trading
// states are `trading_state`, where `*` is every strategy at once.
export type HealthTone = "ok" | "warn" | "bad";

export interface HealthLine {
  name: "签名机" | "引擎";
  word: string;
  tone: HealthTone;
}

const SIGNER: Record<string, [string, HealthTone]> = {
  normal: ["正常", "ok"],
  tighten_only: ["只减仓", "warn"],
  halted: ["已停机", "bad"],
};

const ENGINE: Record<string, [string, HealthTone]> = {
  HALTED: ["已停止交易", "bad"],
  REDUCING: ["只减仓", "warn"],
};

export function healthLines(r: {
  engine: { strategy: string; state: string }[];
  signer: { state: string } | null;
}): HealthLine[] {
  const lines: HealthLine[] = [];
  // A signer that never published has no line: the console does not know its state.
  if (r.signer !== null) {
    const [word, tone] = SIGNER[r.signer.state] ?? [r.signer.state, "warn"];
    lines.push({ name: "签名机", word, tone });
  }
  const all = r.engine.find((t) => t.strategy === "*");
  if (all !== undefined) {
    const [word, tone] = ENGINE[all.state] ?? [all.state, "warn"];
    lines.push({ name: "引擎", word, tone });
  } else if (r.engine.length > 0) {
    lines.push({ name: "引擎", word: `${r.engine.length} 个策略收紧`, tone: "warn" });
  } else {
    lines.push({ name: "引擎", word: "正常", tone: "ok" });
  }
  return lines;
}
