import { cn } from "@sunshine/ui/lib/utils";
import type { ReactNode } from "react";

/**
 * The parts of one line, set apart by space alone: DESIGN.md allows no separator glyphs. Empty
 * parts are left out. It stays inline, so a truncated line still truncates.
 */
export function Parts(props: { children: ReactNode[]; className?: string }) {
  const parts = props.children.filter(
    (p) => p !== null && p !== undefined && p !== false && p !== "",
  );
  return (
    <span className={cn("[&>*+*]:ml-3", props.className)}>
      {parts.map((p, i) => (
        // The parts never reorder: the index is the part's place.
        <span key={i}>{p}</span>
      ))}
    </span>
  );
}
