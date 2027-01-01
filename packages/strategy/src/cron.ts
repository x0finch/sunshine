// What a cron expression may say: five fields, minute hour day month weekday, in UTC. The engine
// reckons the times with Bun.cron, which the Worker that takes packages in does not have, so what it
// takes is held here, the same for both, and no wider than what Bun.cron takes.

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const FIELDS = [
  { name: "分钟", min: 0, max: 59, names: [] as string[] },
  { name: "小时", min: 0, max: 23, names: [] },
  { name: "日", min: 1, max: 31, names: [] },
  { name: "月", min: 1, max: 12, names: MONTHS },
  { name: "星期", min: 0, max: 7, names: DAYS },
] as const;
/** The longest each month can be, February in a leap year. */
const LONGEST = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export const NICKNAMES: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MOST_CHARACTERS = 100;
type Field = (typeof FIELDS)[number];
/** The values one field takes, or what is wrong with it. */
function valuesOf(text: string, f: Field): number[] | string {
  const number = (word: string): number | null => {
    const named = (f.names as readonly string[]).indexOf(word.toUpperCase());
    if (named >= 0) return named + (f.name === "月" ? 1 : 0);
    if (!/^\d{1,2}$/.test(word)) return null;
    const n = Number(word);
    return n >= f.min && n <= f.max ? n : null;
  };
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range, step, more] = part.split("/");
    if (more !== undefined || range === undefined || range === "") return `${f.name}写得不对`;
    const by = step === undefined ? 1 : /^\d{1,2}$/.test(step) ? Number(step) : 0;
    if (by < 1) return `${f.name}的间隔要是正整数`;
    let [from, to]: [number, number] = [f.min, f.max];
    if (range !== "*") {
      const [a, b, c] = range.split("-");
      const start = number(a ?? "");
      const end = b === undefined ? (step === undefined ? start : f.max) : number(b);
      if (c !== undefined || start === null || end === null)
        return `${f.name}只能是 ${f.min} 到 ${f.max}${f.names.length ? " 或英文缩写" : ""}`;
      if (start > end) return `${f.name}的范围要从小到大`;
      [from, to] = [start, end];
    }
    for (let n = from; n <= to; n += by) out.add(n);
  }
  return [...out];
}

/** What is wrong with a cron expression, or null when the engine can keep to it. */
export function cronProblem(expression: string): string | null {
  // Stored with the strategy and read at every time it comes: a cron is short.
  if (expression.length > MOST_CHARACTERS) return `最多 ${MOST_CHARACTERS} 个字符`;
  const written = NICKNAMES[expression.toLowerCase()] ?? expression;
  if (written.startsWith("@"))
    return `“${expression}”不认识，可以写 ${Object.keys(NICKNAMES).join("、")}`;
  // One space between fields and none around them: Bun.cron takes some other spaces and not others.
  const fields = written.split(" ");
  if (fields.length !== 5 || fields.includes(""))
    return "要写 5 段：分钟 小时 日 月 星期，按 UTC，中间各空一格";
  const values: number[][] = [];
  for (const [i, f] of FIELDS.entries()) {
    const got = valuesOf(fields[i]!, f);
    if (typeof got === "string") return got;
    values.push(got);
  }
  // A day of the month that no month it names has, with any weekday: it never comes. A weekday
  // named beside it is either-or, and comes.
  const [, , days, months] = values as [number[], number[], number[], number[], number[]];
  const longest = Math.max(...months.map((m) => LONGEST[m - 1]!));
  if (fields[4] === "*" && Math.min(...days) > longest) return "这个日子永远不会到";
  return null;
}
