// What a cron expression may say, and when it comes: croner reckons both, the same in the Worker that
// takes packages in and in the engine that runs them. Five fields, minute hour day month weekday, in
// UTC: a strategy comes by the minute at most.
import { Cron } from "croner";

export const MOST_CHARACTERS = 100;
const IN_UTC = { timezone: "UTC" } as const;

/** The first time after `after` that the cron names, in UTC; null when it never comes. */
export function nextRun(expression: string, after: Date): Date | null {
  return new Cron(expression, { ...IN_UTC, paused: true }).nextRun(after);
}

/** What is wrong with a cron expression, or null when the engine can keep to it. */
export function cronProblem(expression: string): string | null {
  // Stored with the strategy and read at every time it comes: a cron is short.
  if (expression.length > MOST_CHARACTERS) return `最多 ${MOST_CHARACTERS} 个字符`;
  const validated = Cron.validate(expression, IN_UTC);
  if (!validated.valid) return `写得不对：${validated.message}`;
  // croner also takes seconds and years in a sixth and seventh field; a nickname such as @daily is one.
  const fields = expression.trim().split(/\s+/);
  if (!expression.trim().startsWith("@") && fields.length !== 5)
    return "要写 5 段：分钟 小时 日 月 星期，按 UTC";
  if (nextRun(expression, new Date(0)) === null) return "这个日子永远不会到";
  return null;
}
