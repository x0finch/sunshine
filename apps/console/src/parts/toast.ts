import type { ReactNode } from "react";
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
/** What is said for a moment, over the page. */
export const toast = {
  success: (said: string, more?: More) => glass.success(said, of(more)),
  error: (said: string, more?: More) => glass.error(said, of(more)),
};
