// The dashboard's cards on react-grid-layout: it moves and sizes the cells, the cards are ours.
// A human drags a card by its title row and changes its width at its right edge; a card is as
// tall as its content, which the browser measures.
import { cn } from "@sunshine/ui/lib/utils";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import {
  Responsive,
  getBreakpointFromWidth,
  useContainerWidth,
  verticalCompactor,
  type Layout,
  type ResizeHandleAxis,
} from "react-grid-layout";
import {
  BREAKPOINTS,
  COLS,
  GAP,
  RESIZE_CARD,
  ROW,
  arrange,
  isArranged,
  placedOf,
  readingOrder,
  rowsOf,
  unplaced,
  type Arranged,
  type Breakpoint,
  type CardKind,
  type GridCard,
  type Placed,
  type StoredLayouts,
} from "@/lib/dashboard-layout";

/** The class of a card's title row, which a card is dragged by (styles.css). */
export const CARD_HANDLE = "dash-handle";

const Movable = createContext(false);
/** Whether the card this is drawn in can be dragged now: not on a phone, not under a finger. */
export const useMovable = () => useContext(Movable);

export interface GridCell {
  key: string;
  kind: CardKind;
  /** `open` once the grid has its width: only then may a card ask its source to read again. */
  node: (open: boolean) => ReactNode;
}

// After the last drag or resize, so a run of moves is one write.
const SAVE_AFTER_MS = 600;

const sameRows = (a: Record<string, number>, b: Record<string, number>) => {
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every((k) => a[k] === b[k]);
};

/**
 * Each card's content height in rows, as the browser lays it out. While a card is dragged or
 * resized the grid is given no new heights: it would start the move over.
 */
function useMeasuredRows() {
  const [rows, setRows] = useState<Record<string, number>>({});
  const seen = useRef<Record<string, number>>({});
  const given = useRef<Record<string, number>>({});
  const held = useRef(false);
  const observer = useRef<ResizeObserver | null>(null);
  const keys = useRef(new Map<Element, string>());
  const refs = useRef(new Map<string, (el: HTMLElement | null) => (() => void) | undefined>());

  const flush = useCallback(() => {
    if (held.current) return;
    if (sameRows(given.current, seen.current)) return;
    given.current = { ...seen.current };
    setRows(given.current);
  }, []);
  useLayoutEffect(flush);

  const read = (el: Element, key: string) => {
    seen.current[key] = rowsOf(Math.ceil(el.getBoundingClientRect().height));
  };
  const measure = useCallback(
    (key: string) => {
      let ref = refs.current.get(key);
      if (ref === undefined) {
        ref = (el) => {
          if (el === null) return undefined;
          observer.current ??= new ResizeObserver((entries) => {
            for (const e of entries) {
              const k = keys.current.get(e.target);
              if (k !== undefined) read(e.target, k);
            }
            flush();
          });
          keys.current.set(el, key);
          read(el, key);
          observer.current.observe(el);
          return () => {
            observer.current?.unobserve(el);
            keys.current.delete(el);
          };
        };
        refs.current.set(key, ref);
      }
      return ref;
    },
    [flush],
  );
  useEffect(() => () => observer.current?.disconnect(), []);

  const hold = useCallback(() => {
    held.current = true;
  }, []);
  const release = useCallback(() => {
    held.current = false;
    flush();
  }, [flush]);
  return { rows, measure, hold, release };
}

const FINE = "(pointer: fine)";
const watchPointer = (changed: () => void) => {
  const query = matchMedia(FINE);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
};
/** A mouse or a trackpad: under a finger a drag would take the touch that scrolls the page. */
const useFinePointer = () =>
  useSyncExternalStore(
    watchPointer,
    () => matchMedia(FINE).matches,
    () => false,
  );

const resizeHandle = (axis: ResizeHandleAxis, ref: Ref<HTMLElement>) => (
  <span
    ref={ref}
    role="separator"
    aria-orientation="vertical"
    aria-label={RESIZE_CARD}
    title={RESIZE_CARD}
    className={`react-resizable-handle react-resizable-handle-${axis}`}
  />
);

// The grid's own geometry in CSS, for the server's markup and the first paint, before the
// width react-grid-layout needs is measured. A layout nobody arranged is its two columns at
// their natural heights; an arranged one is its cells at the heights kept with it.
const FLOW: Record<Arranged, { grid: string; column: string; cell: string }> = {
  md: {
    grid: "@min-[720px]:grid-cols-2 @min-[720px]:gap-x-16",
    column: "@min-[720px]:flex @min-[720px]:min-w-0 @min-[720px]:flex-col",
    cell: "",
  },
  lg: {
    grid: "@min-[900px]:grid-cols-2 @min-[900px]:auto-rows-auto @min-[900px]:gap-x-16",
    column: "@min-[900px]:flex @min-[900px]:min-w-0 @min-[900px]:flex-col",
    cell: "@min-[900px]:[grid-column:auto] @min-[900px]:[grid-row:auto] @min-[900px]:pb-12",
  },
};
const CELLS: Record<Arranged, { grid: string; column: string; cell: string }> = {
  md: {
    grid: "@min-[720px]:grid-cols-6 @min-[720px]:auto-rows-[4px] @min-[720px]:gap-x-16",
    column: "",
    cell: "@min-[720px]:[grid-column:var(--md-column)] @min-[720px]:[grid-row:var(--md-row)] @min-[720px]:pb-0",
  },
  lg: {
    grid: "@min-[900px]:grid-cols-12 @min-[900px]:auto-rows-[4px] @min-[900px]:gap-x-16",
    column: "@min-[900px]:contents",
    cell: "@min-[900px]:[grid-column:var(--lg-column)] @min-[900px]:[grid-row:var(--lg-row)] @min-[900px]:pb-0",
  },
};

function BeforeWidth(props: {
  cells: GridCell[];
  layouts: Record<Breakpoint, Layout>;
  flow: Record<Arranged, boolean>;
  measure: ReturnType<typeof useMeasuredRows>["measure"];
}) {
  const { cells, layouts, flow } = props;
  const css = (bp: Arranged) => (flow[bp] ? FLOW[bp] : CELLS[bp]);
  const at = (bp: Arranged, key: string) => layouts[bp].find((l) => l.i === key);
  const cell = (c: GridCell, order: number) => {
    const lg = at("lg", c.key);
    const md = at("md", c.key);
    return (
      <div
        key={c.key}
        style={
          {
            order,
            "--md-column": md && `${md.x + 1} / span ${md.w}`,
            "--md-row": md && `${md.y + 1} / span ${md.h}`,
            "--lg-column": lg && `${lg.x + 1} / span ${lg.w}`,
            "--lg-row": lg && `${lg.y + 1} / span ${lg.h}`,
          } as CSSProperties
        }
        className={cn("min-w-0 pb-12", css("md").cell, css("lg").cell)}
      >
        <div ref={props.measure(c.key)}>{c.node(false)}</div>
      </div>
    );
  };
  return (
    <div className={cn("grid grid-cols-1", css("md").grid, css("lg").grid)}>
      {[0, 1].map((column) => (
        <div key={column} className={cn("contents", css("md").column, css("lg").column)}>
          {cells.map((c, n) => (n % 2 === column ? cell(c, n) : null))}
        </div>
      ))}
    </div>
  );
}

export function DashboardGrid(props: {
  cells: GridCell[];
  /** Where the human left the cards, as the page holds it. */
  stored: StoredLayouts;
  /** A drag or a resize ended: this is the layout now. */
  onArranged: (bp: Arranged, placed: Placed[]) => void;
  /** Some time after the last one: keep what the grid shows. */
  onSave: (bp: Arranged, placed: Placed[]) => void;
}) {
  const { stored } = props;
  // The README's path for a server-rendered page: no grid until its container is measured.
  const { width, containerRef, mounted } = useContainerWidth({ measureBeforeMount: true });
  const { rows, measure, hold, release } = useMeasuredRows();
  const fine = useFinePointer();

  const cells = useMemo(() => readingOrder(props.cells, stored), [props.cells, stored]);
  const layouts = useMemo(() => {
    const cards: GridCard[] = cells.map((c) => ({ key: c.key, kind: c.kind, rows: rows[c.key] }));
    const at = (bp: Breakpoint) => verticalCompactor.compact(arrange(bp, cards, stored), COLS[bp]);
    return { lg: at("lg"), md: at("md"), sm: at("sm") };
  }, [cells, rows, stored]);

  const bp = getBreakpointFromWidth(BREAKPOINTS, width);
  const movable = mounted && isArranged(bp) && fine;

  const shown = useRef({ bp, layouts, onSave: props.onSave });
  useEffect(() => {
    shown.current = { bp, layouts, onSave: props.onSave };
  });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const save = useCallback(() => {
    if (timer.current === undefined) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    const now = shown.current;
    if (isArranged(now.bp)) now.onSave(now.bp, placedOf(now.layouts[now.bp]));
  }, []);
  // Leaving the page inside the wait still keeps the move.
  useEffect(() => save, [save]);

  const { onArranged } = props;
  const settle = useCallback(
    (layout: Layout) => {
      release();
      const now = shown.current.bp;
      if (!isArranged(now)) return;
      onArranged(now, placedOf(layout));
      clearTimeout(timer.current);
      timer.current = setTimeout(save, SAVE_AFTER_MS);
    },
    [onArranged, release, save],
  );

  return (
    // Each card carries the space under it; the last row's is taken back.
    <div ref={containerRef} className="@container -mb-12">
      {mounted ? (
        <Movable.Provider value={movable}>
          <Responsive
            className="dash-grid"
            width={width}
            breakpoints={BREAKPOINTS}
            cols={COLS}
            layouts={layouts}
            rowHeight={ROW}
            margin={[GAP, 0]}
            containerPadding={[0, 0]}
            dragConfig={{ enabled: movable, handle: `.${CARD_HANDLE}`, cancel: "a, button" }}
            resizeConfig={{ enabled: movable, handles: ["e"], handleComponent: resizeHandle }}
            onDragStart={hold}
            onResizeStart={hold}
            onDragStop={settle}
            onResizeStop={settle}
          >
            {cells.map((c) => (
              <div key={c.key}>
                <div ref={measure(c.key)}>{c.node(true)}</div>
              </div>
            ))}
          </Responsive>
        </Movable.Provider>
      ) : (
        <BeforeWidth
          cells={cells}
          layouts={layouts}
          flow={{ lg: unplaced("lg", cells, stored), md: unplaced("md", cells, stored) }}
          measure={measure}
        />
      )}
    </div>
  );
}
