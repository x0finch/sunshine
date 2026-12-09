// What the console can say about each key slot of an approved manifest. The engine reports
// its read keys; trade keys sit in the signing machine's vault, which the console cannot see.
import { HOLDER, type Manifest } from "./manifest";

export interface SlotStatus {
  slot: string;
  permission: "trade" | "read";
  holder: string;
  /** True, false, or null when the console has no way to know. */
  held: boolean | null;
  state: "此处不可见" | "待录入" | "已录入";
  /** The stored read key's fingerprint. */
  print: string | null;
}

export function slotStatus(
  manifest: Manifest,
  readKeys: Record<string, string | null>,
): SlotStatus[] {
  return manifest.keys.map((k) => {
    const base = { slot: k.slot, permission: k.permission, holder: HOLDER[k.permission] };
    if (k.permission === "trade")
      return { ...base, held: null, state: "此处不可见" as const, print: null };
    const print = readKeys[k.slot] ?? null;
    return print === null
      ? { ...base, held: false, state: "待录入" as const, print }
      : { ...base, held: true, state: "已录入" as const, print };
  });
}

/** The read slots that still wait, by name; the strategy does not start before none does. */
export const waitingReadSlots = (slots: SlotStatus[]) =>
  slots.filter((s) => s.held === false).map((s) => s.slot);

/** One agent strategy's place in the order: approval, then keys, then it runs. */
export function agentState(
  strategy: { approvedManifest: string | null; enabled: boolean },
  slots: SlotStatus[] | null,
): string {
  if (strategy.approvedManifest === null) return "待审批";
  if (!strategy.enabled) return "未上线";
  if (slots === null) return "已批准，但策略描述无法读取";
  const waiting = waitingReadSlots(slots);
  return waiting.length > 0 ? `已批准 · 待录入密钥：${waiting.join(", ")}` : "已上线";
}
