import { cn } from "./lib/utils";

// A state's mark, after Linear's: a ring that fills as the thing moves on.
const MARK: Record<string, [string, number]> = {
  waiting: ["text-warning", 0.02],
  resign: ["text-warning", 0.25],
  recorded: ["text-info", 0.35],
  sent: ["text-info", 0.65],
  checking: ["text-info", 0.5],
  filled: ["text-success", 1],
  unfilled: ["text-muted-foreground", 1],
  rejected: ["text-muted-foreground", 1],
  void: ["text-muted-foreground", 1],
  running: ["text-success", 1],
  starting: ["text-info", 0.5],
  restarting: ["text-destructive", 0.5],
  finishing: ["text-muted-foreground", 0.5],
  stopping: ["text-muted-foreground", 0.5],
  off: ["text-muted-foreground", 0.02],
  draft: ["text-muted-foreground", 0.02],
  submitted: ["text-warning", 0.02],
  current: ["text-success", 1],
  retired: ["text-muted-foreground", 0.5],
  closed: ["text-muted-foreground", 1],
  banned: ["text-destructive", 1],
  added: ["text-warning", 0.02],
  invited: ["text-warning", 0.02],
  active: ["text-success", 1],
  removed: ["text-muted-foreground", 1],
  expired: ["text-muted-foreground", 1],
  pending: ["text-info", 0.02],
  retrying: ["text-warning", 0.5],
  merged: ["text-muted-foreground", 1],
  usable: ["text-success", 1],
  refused: ["text-destructive", 1],
  dead: ["text-destructive", 1],
  failed: ["text-destructive", 1],
};
export function Mark({ state, className }: { state: string; className?: string }) {
  const [color, part] = MARK[state] ?? ["text-muted-foreground", 0.02],
    c = 2 * Math.PI * 2;
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={cn("size-3.5 shrink-0", color, className)}>
      <circle
        cx="7"
        cy="7"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray={part < 0.1 ? "2 1.6" : undefined}
      />
      {part >= 1 ? (
        <circle cx="7" cy="7" r="3.6" fill="currentColor" />
      ) : (
        part > 0.1 && (
          <circle
            cx="7"
            cy="7"
            r="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="4"
            strokeDasharray={`${c * part} ${c}`}
            transform="rotate(-90 7 7)"
          />
        )
      )}
    </svg>
  );
}
