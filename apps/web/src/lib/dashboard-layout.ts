// Where the dashboard's cards sit. react-grid-layout moves and sizes them; this decides what it
// is given: a card's stored place when the human gave it one, a default place otherwise, and
// what of a stored layout is fit to keep.
import type { CardView } from "@sunshine/signer/contracts";

/**
 * The grid's own width above which each layout begins, and its columns: twelve from 900 px, six
 * from 720 px, where two cards side by side are as wide as they were before the grid (328 px).
 * react-grid-layout takes a layout above its width, the CSS that stands in before it
 * (components/dashboard-grid.tsx) at its width and above.
 */
export const BREAKPOINTS = { lg: 899, md: 719, sm: 0 } as const;
export const COLS = { lg: 12, md: 6, sm: 1 } as const;
export type Breakpoint = keyof typeof COLS;

/** The layouts a human arranges and the console keeps: a phone's one column is never dragged. */
export const ARRANGED = ["lg", "md"] as const;
export type Arranged = (typeof ARRANGED)[number];
export const isArranged = (bp: string): bp is Arranged => bp === "lg" || bp === "md";

/** A row is one step of the spacing scale, so a card's height is its content's to the pixel. */
export const ROW = 4;
/** Between two cards side by side, and under each card. */
export const GAP = 64;
export const BELOW = 48;

/** A card nobody placed is half the grid wide: two columns, one on a phone. */
const DEFAULT_W: Record<Breakpoint, number> = { lg: 6, md: 3, sm: 1 };

export type CardKind = "default" | CardView["kind"];

/**
 * The narrowest each kind of card is drawn whole, in columns. At the narrowest grid of its
 * breakpoint four of twelve columns are 257 px, five 338 px and six 418 px; three of six are
 * 328 px.
 */
export const MIN_W: Record<CardKind, Record<Arranged, number>> = {
  default: { lg: 5, md: 3 },
  figures: { lg: 4, md: 3 },
  sparkline: { lg: 5, md: 3 },
  line: { lg: 4, md: 3 },
  donut: { lg: 4, md: 3 },
  positions: { lg: 6, md: 3 },
  details: { lg: 4, md: 3 },
};

/** A card's height in rows before the browser measured it and with none kept: 320 px. */
export const UNMEASURED_ROWS = 80;

/** The rows a card of this many pixels takes, with the space under it. */
export const rowsOf = (px: number): number => Math.ceil((px + BELOW) / ROW);

export const MAX_PLACED = 200;
/** react-grid-layout's own bound on a layout it is given (MAX_GRID_ROWS). */
export const MAX_ROWS = 10_000;

export const MOVE_CARD = "拖动标题栏移动卡片";
export const RESIZE_CARD = "拖动调整卡片宽度";
export const RESET_LAYOUT = "恢复默认布局";
/** What the page says when a layout could not be kept, with the reason the save gave. */
export const saveFailed = (reason: string): string => `布局没有保存：${reason}`;
export const BAD_LAYOUT = "布局的格式不对";

/** A card's place as the console keeps it: its key, its cell and its size in columns and rows. */
export interface Placed {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type StoredLayouts = Partial<Record<Arranged, Placed[]>>;

/**
 * A default card's key is its strategy's or source's id. A proposed card's id is drawn from the
 * same names, so its key says which it is.
 */
export const agentCardKey = (id: string): string => `card:${id}`;

const KEY = /^(card:)?[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const FIELDS = ["h", "key", "w", "x", "y"];

const whole = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** A layout as it may be kept for a breakpoint, or null when it is not one. */
export function readPlaced(value: unknown, bp: Arranged): Placed[] | null {
  if (!Array.isArray(value) || value.length > MAX_PLACED) return null;
  const cols = COLS[bp];
  const seen = new Set<string>();
  const out: Placed[] = [];
  for (const v of value as unknown[]) {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
    const p = v as Record<string, unknown>;
    if (Object.keys(p).sort().join() !== FIELDS.join()) return null;
    if (typeof p.key !== "string" || !KEY.test(p.key) || seen.has(p.key)) return null;
    if (!whole(p.w, 1, cols) || !whole(p.x, 0, cols - p.w)) return null;
    if (!whole(p.y, 0, MAX_ROWS) || !whole(p.h, 1, MAX_ROWS)) return null;
    seen.add(p.key);
    out.push({ key: p.key, x: p.x, y: p.y, w: p.w, h: p.h });
  }
  return out;
}

/** What a save sends: a breakpoint a human arranges and its layout. */
export function readSave(value: unknown): { breakpoint: Arranged; items: Placed[] } | null {
  if (typeof value !== "object" || value === null) return null;
  const { breakpoint, items } = value as Record<string, unknown>;
  if (typeof breakpoint !== "string" || !isArranged(breakpoint)) return null;
  const placed = readPlaced(items, breakpoint);
  return placed === null ? null : { breakpoint, items: placed };
}

/** A card the grid is to hold. */
export interface GridCard {
  key: string;
  kind: CardKind;
  /** Its content's height in rows once the browser measured it. */
  rows?: number;
}

/** A card's cell as react-grid-layout takes it (its `LayoutItem`). */
export interface GridItem {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minW: number;
  static?: boolean;
}

/**
 * The cards in the order a narrower screen reads them: as the human arranged them on the
 * widest layout kept, row by row, then those never placed in the order they were given.
 */
export function readingOrder<C extends { key: string }>(cards: C[], stored: StoredLayouts): C[] {
  const kept = stored.lg ?? stored.md ?? [];
  const at = new Map(kept.map((p) => [p.key, p]));
  const rank = (c: C) => at.get(c.key);
  return cards
    .map((c, i) => ({ c, i }))
    .sort((a, b) => {
      const p = rank(a.c);
      const q = rank(b.c);
      if (p === undefined || q === undefined) return p === q ? a.i - b.i : p === undefined ? 1 : -1;
      return p.y - q.y || p.x - q.x || a.i - b.i;
    })
    .map(({ c }) => c);
}

/** Whether none of these cards has a place kept at this breakpoint: the default layout. */
export function unplaced(bp: Breakpoint, cards: { key: string }[], stored: StoredLayouts): boolean {
  if (!isArranged(bp)) return true;
  const kept = new Set((stored[bp] ?? []).map((p) => p.key));
  return !cards.some((c) => kept.has(c.key));
}

/**
 * The layout the grid is given at a breakpoint. A card keeps the place and width the human gave
 * it; one without is dealt into the default columns under everything placed, in the order
 * given; a kept place of a card that is gone is left out. A card is as tall as its content:
 * the height kept with a place only stands in until the browser has measured it.
 */
export function arrange(bp: Breakpoint, cards: GridCard[], stored: StoredLayouts): GridItem[] {
  const cols = COLS[bp];
  const kept = new Map((isArranged(bp) ? (stored[bp] ?? []) : []).map((p) => [p.key, p]));
  const minW = (c: GridCard) => (isArranged(bp) ? MIN_W[c.kind][bp] : 1);
  const placed: GridItem[] = [];
  const rest: GridCard[] = [];
  for (const c of cards) {
    const p = kept.get(c.key);
    if (p === undefined) {
      rest.push(c);
      continue;
    }
    const w = Math.min(cols, Math.max(minW(c), p.w));
    placed.push({
      i: c.key,
      x: Math.min(p.x, cols - w),
      y: p.y,
      w,
      h: c.rows ?? p.h,
      minW: minW(c),
    });
  }
  const w = DEFAULT_W[bp];
  const under = placed.reduce((bottom, p) => Math.max(bottom, p.y + p.h), 0);
  const bottoms = Array.from({ length: cols / w }, () => under);
  const dealt = rest.map((c, n): GridItem => {
    const column = n % bottoms.length;
    const h = c.rows ?? UNMEASURED_ROWS;
    const y = bottoms[column] as number;
    bottoms[column] = y + h;
    return {
      i: c.key,
      x: column * w,
      y,
      w,
      h,
      minW: Math.min(w, minW(c)),
      ...(isArranged(bp) ? {} : { static: true }),
    };
  });
  return [...placed, ...dealt];
}

/** A layout as the grid shows it, as the console keeps it. */
export const placedOf = (
  layout: readonly { i: string; x: number; y: number; w: number; h: number }[],
): Placed[] => layout.map((l) => ({ key: l.i, x: l.x, y: l.y, w: l.w, h: l.h }));
