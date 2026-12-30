import type { ReactNode } from "react";
import { canGather, GATHER } from "@/glass/glass-gather";
import { toast as glass } from "@/glass/glass-toast";

interface More {
  /** One of each at a time. */
  id?: string;
  description?: ReactNode;
  duration?: number;
  action?: { label: string; onClick: () => void };
}
const of = ({ action, ...rest }: More = {}) => ({
  ...rest,
  ...(action && { action: { label: action.label, onAction: action.onClick } }),
});
/** How long after a message is shown the page has leant in towards it (ms): the library waits a
 * moment before it begins, so that a message only passing through moves nothing. */
const LEANT_IN = 60 + GATHER.in;
/**
 * Has another page take this one's place under a message just shown. The page leans in towards the
 * message and ripples as it lets go, and it is pictured for that when the lean begins: one that gave
 * way before would have nothing to lean. So the other comes once this one has leant in, and the
 * ripple runs out over it. Where nothing leans, it comes at once; and not at all when the owner
 * has gone elsewhere meanwhile.
 */
export function underMessage(replace: () => void): void {
  if (!canGather()) return replace();
  const from = location.pathname;
  setTimeout(() => location.pathname === from && replace(), LEANT_IN);
}

/** What is said for a moment, over the page. */
export const toast = {
  success: (said: string, more?: More) => glass.success(said, of(more)),
  error: (said: string, more?: More) => glass.error(said, of(more)),
};
