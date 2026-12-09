// What the console can say about each key slot of an approved manifest. The engine reports
// its read keys; trade keys sit in the signing machine's vault, which the console cannot see.
import { HOLDER, type Manifest } from "./manifest";

export interface SlotStatus {
  slot: string;
  permission: "trade" | "read";
  holder: string;
  /** True, false, or null when the console has no way to know. */
  held: boolean | null;
  state: "Not visible" | "Waiting" | "Stored";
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
      return { ...base, held: null, state: "Not visible" as const, print: null };
    const print = readKeys[k.slot] ?? null;
    return print === null
      ? { ...base, held: false, state: "Waiting" as const, print }
      : { ...base, held: true, state: "Stored" as const, print };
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
  if (strategy.approvedManifest === null) return "Waiting for your approval";
  if (!strategy.enabled) return "Off";
  if (slots === null) return "Approved, but its manifest cannot be read";
  const waiting = waitingReadSlots(slots);
  return waiting.length > 0 ? `Approved · waiting for a key: ${waiting.join(", ")}` : "Live";
}
