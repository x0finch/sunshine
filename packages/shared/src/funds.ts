// What a strategy has, day by day, as every page shows it.
import type { Funds, Series } from "./views.ts";

const DAY = 86_400_000;
/** A day as `YYYY-MM-DD` on the reader's own calendar. */
export const dayOf = (at: Date): string =>
  `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
const back = (today: string, days: number): string =>
  new Date(Date.parse(today) - days * DAY).toISOString().slice(0, 10);

/**
 * One figure for each of the last `span` days up to `today`, and what came before the first of them.
 * A day it said nothing keeps the figure of the day before; days before its first are left out.
 */
export function daily(
  points: Funds[string] | undefined,
  now: number | null,
  today: string,
  span: number,
): { list: number[]; before: number | null } {
  const said = new Map((points ?? []).map((p) => [p.day, p.value]));
  if (now !== null) said.set(today, now);
  const start = back(today, span - 1);
  let last = (points ?? []).filter((p) => p.day < start).at(-1)?.value ?? null;
  const before = last;
  const list: number[] = [];
  for (let n = span - 1; n >= 0; n--) {
    last = said.get(back(today, n)) ?? last;
    if (last !== null) list.push(last);
  }
  return { list, before };
}

const HOUR = 3_600_000;
/** The start of every hour from the first anything was said in to the one `now` is in. */
export function hoursOf(said: (Series | undefined)[], now: number): number[] {
  const from = Math.min(now, ...said.flatMap((s) => (s?.at.length ? [Date.parse(s.at[0]!)] : [])));
  const [first, last] = [Math.floor(from / HOUR), Math.floor(now / HOUR)];
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * HOUR);
}

/** One figure for each of these hours, the last of them `now`. As with days, an hour it said nothing
 * keeps the figure before, and hours before its first are left out. */
export function hourly(said: Series | undefined, now: number | null, hours: number[]): number[] {
  const at = (said?.at ?? []).map((t) => Date.parse(t));
  const list = hours.flatMap((t) => {
    const i = at.findLastIndex((x) => x < t + HOUR);
    return i < 0 ? [] : [said!.value[i]!];
  });
  if (now !== null) list.splice(-1, 1, now);
  return list;
}

/** Days or hours of several strategies added up, each counted from its first; the last is now. */
export const together = (lists: number[][]): number[] => {
  const longest = Math.max(0, ...lists.map((l) => l.length));
  return Array.from({ length: longest }, (_, i) =>
    lists.reduce((sum, l) => sum + (l[l.length - longest + i] ?? 0), 0),
  );
};

/** How many decimals show four figures of what there is: a change is written with as many. */
export const decimals = (funds: number): number =>
  funds === 0 ? 4 : Math.min(8, Math.max(2, 3 - Math.floor(Math.log10(Math.abs(funds)))));

/** As many for a change, or more: two figures of it always tell, where it is little beside the whole. */
export const decimalsOf = (change: number, funds: number): number =>
  change === 0
    ? decimals(funds)
    : Math.min(8, Math.max(decimals(funds), 1 - Math.floor(Math.log10(Math.abs(change)))));

export const amount = (n: number, digits: number, plus = ""): string => {
  const text = Math.abs(n).toFixed(digits);
  if (Number(text) === 0) return "0";
  const [whole, part] = text.split(".");
  // Thousands are set apart, as a strategy's own figures are.
  const grouped = whole!.replace(/\B(?=(\d{3})+$)/g, ",");
  return (n < 0 ? "−" : plus) + grouped + (part ? `.${part}` : "");
};
