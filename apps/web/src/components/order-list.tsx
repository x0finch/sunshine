import { KIND_WORD, SIDE_WORD } from "@/lib/run-board";
import type { RecentOrder } from "@/lib/server/tables";

export function trade(o: RecentOrder): string {
  if (o.side === null || o.size === null) return KIND_WORD[o.kind] ?? o.kind;
  const what = `${KIND_WORD[o.kind] ?? o.kind} ${SIDE_WORD[o.side] ?? o.side} ${o.size} 张`;
  return o.price === null ? what : `${what} @ ${o.price}`;
}
