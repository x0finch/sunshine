// A figure whose course a strategy keeps, a minute to a row (0013_point_minutes.sql): how a minute is
// kept, from the engine's call and from what an engine before kept on its disk alike.
import { sql, type SQL } from "drizzle-orm";
import { MOST_POINT_BYTES, type PointMinute } from "@sunshine/shared/records";
import { pointMinutes } from "./schema.ts";

/** Whether it can be kept: points of that minute, each a time and a value of JSON no larger than a
 * value may be. What the value is, is the strategy's. */
export function soundMinute(given: Partial<PointMinute>): boolean {
  const { minute, points } = given;
  if (typeof minute !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(minute)) return false;
  if (!Array.isArray(points) || points.length === 0) return false;
  return points.every(
    (p) =>
      Array.isArray(p) &&
      p.length === 2 &&
      typeof p[0] === "string" &&
      p[0].startsWith(minute) &&
      p[1] !== undefined &&
      new TextEncoder().encode(JSON.stringify(p[1])).length <= MOST_POINT_BYTES,
  );
}

/** Keeps the minutes that `rows` selects as (strategy, name, minute, points), points as JSON. A minute
 * that is there already takes in the points it did not have, in the order of their time, and is
 * written only then: a minute sent again writes nothing. */
export function keepMinutes(rows: SQL): SQL {
  const stored = sql.raw(`"pointMinutes"."points"`);
  return sql`INSERT INTO ${pointMinutes} (strategy, name, minute, points) ${rows}
    ON CONFLICT DO UPDATE SET points = (
      SELECT json_group_array(json(v)) FROM (
        SELECT v FROM (
          SELECT value v FROM json_each(${stored})
          UNION SELECT value FROM json_each(excluded.points))
        ORDER BY v ->> '$[0]'))
    WHERE EXISTS (
      SELECT 1 FROM json_each(excluded.points) e
      WHERE e.value NOT IN (SELECT value FROM json_each(${stored})))`;
}
