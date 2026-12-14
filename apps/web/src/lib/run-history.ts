// When things happened, on the console's wall clock, for the run pages.

/** The wall clock the run pages' history rows are read on. */
export const DISPLAY_TZ = "America/Vancouver";

/** The parts of an instant on the wall clock of a time zone. */
function wall(
  t: number,
  tz: string,
): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(t)
      .map((p) => [p.type, Number(p.value)]),
  );
  return {
    y: parts.year,
    mo: parts.month,
    d: parts.day,
    h: parts.hour,
    mi: parts.minute,
    s: parts.second,
  };
}

/** An instant to the second on the wall clock of `tz`, for a history row: "06-15 03:00:05". */
export function stamp(ts: string, tz: string = DISPLAY_TZ): string {
  const w = wall(Date.parse(ts), tz);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(w.mo)}-${two(w.d)} ${two(w.h)}:${two(w.mi)}:${two(w.s)}`;
}

/**
 * When something happened, as the run pages show it (#72 common): within the hour "N 分钟前",
 * earlier today "09:42", another day "12-10 09:42", on the console's wall clock.
 */
export function when(ts: string, now: number, tz: string = DISPLAY_TZ): string {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return "";
  const d = Math.max(0, now - t);
  if (d < 60_000) return "刚刚";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  const w = wall(t, tz);
  const n = wall(now, tz);
  const two = (x: number) => String(x).padStart(2, "0");
  const clock = `${two(w.h)}:${two(w.mi)}`;
  return w.y === n.y && w.mo === n.mo && w.d === n.d ? clock : `${two(w.mo)}-${two(w.d)} ${clock}`;
}
