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
