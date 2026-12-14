// What the run page's 操作 menu shows of a strategy's declaration (#86, panel.schema.json), and
// its status lines. The declaration is channel-neutral, in Telegram's shape: a command with an
// inline keyboard of buttons. Here the platform's default commands come first, then the
// strategy's own; a command with buttons is a submenu of choices, its current one marked. Display
// only: the strategy decides what a press means, and every press needs the human's passkey.
import type { Panel, PanelButton, PanelCommand, StatusLine } from "@sunshine/signer/contracts";

export type { Panel, PanelButton, PanelCommand, StatusLine };

/** One thing the human can press: the command, the button's data, and the words they saw. */
export interface Press {
  command: string;
  data: string | null;
  /** The words of the press as the human reads them in the confirmation and the outcome. */
  text: string;
}

/** A command as the menu shows it: a plain item, or a submenu of its buttons. */
export type MenuEntry =
  | { kind: "item"; command: string; label: string; destructive: boolean; press: Press }
  | {
      kind: "choices";
      command: string;
      label: string;
      /** The words of the button in force; null when none is. */
      current: string | null;
      currentData: string | null;
      choices: { data: string; label: string; press: Press }[];
    };

export interface Menu {
  defaults: MenuEntry[];
  commands: MenuEntry[];
}

/** The defaults the platform gives every strategy, while it has declared nothing yet. */
export const DEFAULT_PANEL: Panel = {
  defaults: [
    { command: "pause", description: "暂停开仓" },
    { command: "close", description: "立刻平仓" },
  ],
  commands: [],
  status: [],
};

/** Commands that act on what the strategy holds, tinted as such. */
const DESTRUCTIVE = new Set(["close"]);

function entry(c: PanelCommand): MenuEntry {
  const buttons = (c.inline_keyboard ?? []).flat();
  if (buttons.length === 0) {
    return {
      kind: "item",
      command: c.command,
      label: c.description,
      destructive: DESTRUCTIVE.has(c.command),
      press: { command: c.command, data: null, text: c.description },
    };
  }
  const now = buttons.find((b) => b.callback_data === c.current) ?? null;
  return {
    kind: "choices",
    command: c.command,
    label: c.description,
    current: now?.text ?? null,
    currentData: now?.callback_data ?? null,
    choices: buttons.map((b) => ({
      data: b.callback_data,
      label: b.text,
      press: pressOf(c, b),
    })),
  };
}

/** A button of a command, as one press: "杠杆 1.5 倍". */
export function pressOf(c: { command: string; description: string }, b: PanelButton): Press {
  return { command: c.command, data: b.callback_data, text: `${c.description} ${b.text}` };
}

export function menuOf(panel: Panel | null): Menu {
  const p = panel ?? DEFAULT_PANEL;
  return { defaults: p.defaults.map(entry), commands: p.commands.map(entry) };
}

/** The parts of an instant on the viewer's wall clock. */
function wall(t: number, tz: string | undefined) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(t)
      .map((p) => [p.type, Number(p.value)]),
  );
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour, mi: parts.minute };
}

const two = (n: number) => String(n).padStart(2, "0");

/** Whole days from the viewer's date of `a` to that of `b`. */
function daysBetween(a: ReturnType<typeof wall>, b: ReturnType<typeof wall>): number {
  return Math.round((Date.UTC(b.y, b.mo - 1, b.d) - Date.UTC(a.y, a.mo - 1, a.d)) / 86_400_000);
}

/**
 * A time a strategy reported (UTC), as the viewer reads it in their own time zone: within the
 * hour "20 分钟后" or "20 分钟前", later today "3 小时后", tomorrow "明天 17:00", yesterday
 * "昨天 09:00", further "12月20日 17:00". `exact` is the full local time, for a title or a long
 * press. `tz` is the viewer's zone; left out, the runtime's own.
 */
export function relativeTime(
  at: string,
  now: number,
  tz?: string,
): { text: string; exact: string } {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return { text: "—", exact: "" };
  const w = wall(t, tz);
  const exact = `${w.y}年${w.mo}月${w.d}日 ${two(w.h)}:${two(w.mi)}`;
  const d = t - now;
  const a = Math.abs(d);
  const clock = `${two(w.h)}:${two(w.mi)}`;
  if (a < 60_000) return { text: "现在", exact };
  if (a < 3_600_000) {
    const m = Math.floor(a / 60_000);
    return { text: d > 0 ? `${m} 分钟后` : `${m} 分钟前`, exact };
  }
  const days = daysBetween(wall(now, tz), w);
  if (days === 0) {
    const h = Math.floor(a / 3_600_000);
    return { text: d > 0 ? `${h} 小时后` : `${h} 小时前`, exact };
  }
  if (days === 1) return { text: `明天 ${clock}`, exact };
  if (days === -1) return { text: `昨天 ${clock}`, exact };
  return { text: `${w.mo}月${w.d}日 ${clock}`, exact };
}

/** A status line's value: its text, or its time relative to now in the viewer's zone. */
export function statusValue(
  s: StatusLine,
  now: number,
  tz?: string,
): { text: string; exact: string | null } {
  if (s.at !== undefined) {
    const r = relativeTime(s.at, now, tz);
    return { text: s.text === undefined ? r.text : `${s.text} ${r.text}`, exact: r.exact };
  }
  return { text: s.text ?? "—", exact: null };
}
