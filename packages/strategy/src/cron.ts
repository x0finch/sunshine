// What a cron expression may say, and when it comes: croner reckons both, the same in the Worker that
// takes packages in and in the engine that runs them. Five fields, minute hour day month weekday, in
// UTC: a strategy comes by the minute at most.
import { Cron } from "croner";

export const MOST_CHARACTERS = 100;
/** In UTC, and five fields only: croner also takes seconds and years in a sixth and seventh. */
const OPTIONS = { timezone: "UTC", mode: "5-part" } as const;

/** The first time after `after` that the cron names, in UTC; null when it never comes. */
export function nextRun(expression: string, after: Date): Date | null {
  return new Cron(expression, { ...OPTIONS, paused: true }).nextRun(after);
}

/** The last time before `before` that the cron names, in UTC; null when there was none. */
export function previousRun(expression: string, before: Date): Date | null {
  return new Cron(expression, { ...OPTIONS, paused: true }).previousRuns(1, before)[0] ?? null;
}

/** What is wrong with a cron expression, or null when the engine can keep to it. */
export function cronProblem(expression: string): string | null {
  // Stored with the strategy and read at every time it comes: a cron is short.
  if (expression.length > MOST_CHARACTERS) return `最多 ${MOST_CHARACTERS} 个字符`;
  const validated = Cron.validate(expression, OPTIONS);
  // croner names the field that is wrong; only a count of fields is ours to say in words.
  if (!validated.valid)
    return validated.field
      ? `写得不对：${validated.message}`
      : `要写 5 段：分钟 小时 日 月 星期，按 UTC。${validated.message}`;
  if (nextRun(expression, new Date(0)) === null) return "这个日子永远不会到";
  return null;
}
