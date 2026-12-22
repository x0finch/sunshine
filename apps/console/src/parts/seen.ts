// Which messages this device has shown its owner. Only a convenience: nothing depends on it, so
// it stays on the device.
import type { NoticeRecord } from "@sunshine/shared/records";
import { useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { queries } from "@/api";

interface Seen {
  /** Everything up to here was seen, and these after it. */
  upTo: string;
  ids: string[];
}
const KEY = "seen";
let kept: Seen | null = null;
const listeners = new Set<() => void>();

function read(): Seen {
  if (kept) return kept;
  try {
    kept = JSON.parse(localStorage.getItem(KEY) ?? "null") as Seen | null;
  } catch {
    // Nothing kept, or nothing to read it from.
  }
  // On a new device all there is counts as seen, or a hundred dots would greet its owner.
  return (kept ??= write({ upTo: new Date().toISOString(), ids: [] }));
}
function write(next: Seen): Seen {
  kept = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // A private window: it lasts as long as the page.
  }
  for (const l of listeners) l();
  return next;
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useSeen() {
  const seen = useSyncExternalStore(subscribe, read, read);
  const { data } = useQuery({ ...queries.notices, refetchInterval: 10_000 });
  const fresh = (n: NoticeRecord) =>
    n.state !== "merged" && n.at > seen.upTo && !seen.ids.includes(n.id);
  return {
    fresh,
    news: data?.filter(fresh).length ?? 0,
    see: (id: string) => {
      if (!seen.ids.includes(id)) write({ ...seen, ids: [...seen.ids, id] });
    },
    seeAll: () => write({ upTo: new Date().toISOString(), ids: [] }),
  };
}
