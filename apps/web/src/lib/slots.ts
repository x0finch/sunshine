// What the console can say about each key slot of an approved manifest. The engine's table
// holds the read keys' fingerprints; of a trade key, which sits in the signing machine's vault,
// the console sees only the signer's receipt that it applied one.
import { HOLDER, type Manifest } from "./manifest";

export interface SlotStatus {
  slot: string;
  permission: "trade" | "read";
  holder: string;
  held: boolean;
  state: "待录入" | "已录入" | "已拒绝";
  /** The stored read key's fingerprint. */
  print: string | null;
  /** Why the process manager refused the read key last entered here, when it did. */
  refusal: string | null;
}

export function slotStatus(
  manifest: Manifest,
  readKeys: Record<string, string | null>,
  tradeKeys: string[],
  readKeyRefusals: Record<string, string> = {},
): SlotStatus[] {
  return manifest.keys.map((k) => {
    const base = { slot: k.slot, permission: k.permission, holder: HOLDER[k.permission] };
    if (k.permission === "trade") {
      const held = tradeKeys.includes(k.slot);
      return {
        ...base,
        held,
        state: held ? ("已录入" as const) : ("待录入" as const),
        print: null,
        refusal: null,
      };
    }
    const print = readKeys[k.slot] ?? null;
    const refusal = readKeyRefusals[k.slot] ?? null;
    if (refusal !== null) return { ...base, held: print !== null, state: "已拒绝", print, refusal };
    return print === null
      ? { ...base, held: false, state: "待录入" as const, print, refusal }
      : { ...base, held: true, state: "已录入" as const, print, refusal };
  });
}
