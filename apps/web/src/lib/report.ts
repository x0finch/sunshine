// A strategy's report (report.schema.json) as the console shows it. The strategy says what
// is true; this decides how it reads: a value by its kind, a time in the viewer's own zone, a
// markdown detail with bold, code, links and line breaks only.
import type { Report, ReportValue } from "@sunshine/signer/contracts";
import { relativeTime } from "./commands.ts";

/** The report format this console knows; for any other it shows the summary only. */
export const KNOWN_VERSION = 1;

export const knows = (r: Report): boolean => r.version === KNOWN_VERSION;

const grouped = (digits: number) =>
  new Intl.NumberFormat("en-US", { maximumFractionDigits: digits });
const COUNT = grouped(8);
const PRICE = grouped(2);
const AMOUNT = grouped(8);
const RATIO = grouped(2);
const PERCENT = grouped(1);

function duration(secs: number): string {
  const s = Math.abs(Math.round(secs));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
  if (s < 86_400) {
    const m = Math.floor((s % 3600) / 60);
    return m === 0 ? `${Math.floor(s / 3600)} 小时` : `${Math.floor(s / 3600)} 小时 ${m} 分钟`;
  }
  const h = Math.floor((s % 86_400) / 3600);
  return h === 0 ? `${Math.floor(s / 86_400)} 天` : `${Math.floor(s / 86_400)} 天 ${h} 小时`;
}

/**
 * A value as its kind reads: thousands separators, `percent` a fraction shown as "22.8%",
 * `duration` seconds as "3 天 4 小时", `time` Unix seconds relative to now in the viewer's zone.
 * `signed` puts a sign on a profit. The unit follows after a space.
 */
export function valueText(
  v: ReportValue,
  now: number,
  opts: { signed?: boolean; tz?: string } = {},
): { text: string; exact?: string } {
  if (!Number.isFinite(v.value)) return { text: "—" };
  if (v.kind === "time") {
    const r = relativeTime(new Date(v.value * 1000).toISOString(), now, opts.tz);
    return { text: r.text, exact: r.exact };
  }
  const n = v.value;
  const body =
    v.kind === "percent"
      ? `${PERCENT.format(Math.abs(n) * 100)}%`
      : v.kind === "duration"
        ? duration(n)
        : (v.kind === "price"
            ? PRICE
            : v.kind === "ratio"
              ? RATIO
              : v.kind === "count"
                ? COUNT
                : AMOUNT
          ).format(Math.abs(n));
  const sign = n < 0 ? "-" : opts.signed && n > 0 ? "+" : "";
  return { text: `${sign}${body}${v.unit === undefined ? "" : ` ${v.unit}`}` };
}

/** Whose word a report is, and how long ago it was made: "数据源自报 3 分钟前". */
export const reportedBy = (noun: string, madeAt: string | null, now: number): string =>
  madeAt === null ? `${noun}自报` : `${noun}自报 ${relativeTime(madeAt, now).text}`;

/** What a report's `next_at` is called: a strategy decides next, a data source reads next. */
export const nextWord = (source: boolean): string => (source ? "下次读取" : "下次决策");

/** A refresh was asked and no newer report came in time. */
export const unanswered = (noun: string): string => `${noun}暂未回应`;
export const ASK_FAILED = "未能发出刷新请求";

export type Piece =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string }
  | { kind: "time"; at: string }
  | { kind: "break" };

const TIME = String.raw`\{at:\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\}`;
const MARKS = new RegExp(
  String.raw`${TIME}|\*\*(.+?)\*\*|` +
    "`([^`]+)`" +
    String.raw`|\[([^\]]+)\]\((https?://[^\s)]+)\)|\n`,
  "g",
);
const TIMES = new RegExp(`${TIME}|\\n`, "g");

/**
 * A detail's text in pieces. A plain detail keeps its words as they are but for its times and
 * line breaks; a markdown one also has bold, code and links to http(s) only. Nothing is HTML.
 */
export function pieces(text: string, format: "plain" | "markdown"): Piece[] {
  const out: Piece[] = [];
  const marks = format === "markdown" ? MARKS : TIMES;
  marks.lastIndex = 0;
  let last = 0;
  for (let m = marks.exec(text); m !== null; m = marks.exec(text)) {
    if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
    last = m.index + m[0].length;
    if (m[1] !== undefined) out.push({ kind: "time", at: m[1] });
    else if (m[0] === "\n") out.push({ kind: "break" });
    else if (m[2] !== undefined) out.push({ kind: "bold", text: m[2] });
    else if (m[3] !== undefined) out.push({ kind: "code", text: m[3] });
    else if (m[4] !== undefined && m[5] !== undefined)
      out.push({ kind: "link", text: m[4], href: m[5] });
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}
