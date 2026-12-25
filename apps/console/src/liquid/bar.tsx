import { cn } from "@sunshine/kit/utils";
import { useEffect, useLayoutEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { floats, Still } from "@/parts/glass";
import { band, Lens, stretch } from "./lens";

/** Points the drop stands clear of the bar's edge at rest, and grows by when it rises. */
const [INSET, GROWS] = [4, 16];
/** Points the drop gives at most when it is pulled past an end of the bar. */
const GIVES = 8;

/** The places of the app in one body of glass. A drop lies on the one that is open; a finger lifts
 * it and slides it to another. */
export function LiquidBar<T extends string>(p: {
  label: string;
  at: T;
  items: readonly { to: T; text: string; icon: ReactNode }[];
  go: (to: T) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const drop = useRef<HTMLElement>(null);
  const lens = useRef<Lens>(null);
  const held = useRef<{ from: number; at: number } | null>(null);
  const here = Math.max(
    0,
    p.items.findIndex((i) => i.to === p.at),
  );
  const count = p.items.length;
  // Read when the bar changes and when a finger comes down, never while the drop moves: a frame
  // that asks the page for sizes makes it lay itself out again.
  const size = useRef({ width: 0, item: 0, high: 0, left: 0, top: 0 });
  const seen = useRef<HTMLElement[]>([]);
  const measure = () => {
    const box = bar.current!.getBoundingClientRect();
    const width = bar.current!.clientWidth;
    const item = (width - 2 * INSET) / count;
    size.current = { width, item, high: bar.current!.clientHeight, left: box.left, top: box.top };
    drop.current!.style.width = `${item}px`;
    seen.current = [...bar.current!.querySelectorAll<HTMLElement>("[data-seen]")];
    return { width, item, center: (i: number) => INSET + item * (i + 0.5) };
  };

  useLayoutEffect(() => {
    const it = new Lens((at, up, speed) => {
      const el = drop.current;
      if (!el) return;
      const { item } = size.current;
      const [along, across] = stretch(speed * up);
      const wide = 1 + (GROWS / item) * up;
      const high = 1 + (GROWS / (size.current.high - 2 * INSET)) * up;
      el.style.transform = `translateX(${at - item / 2}px) scale(${wide * along}, ${high * across})`;
      el.style.setProperty("--up", String(Math.max(0, Math.min(1, up))));
      // What lies under the risen drop is seen larger, as through a lens.
      for (const [i, x] of seen.current.entries()) {
        const near = Math.max(0, 1 - Math.abs(INSET + item * (i + 0.5) - at) / item);
        x.style.transform = `scale(${1 + 0.14 * up * near})`;
        x.style.setProperty("--near", String(near));
      }
    });
    lens.current = it;
    const settle = () => it.jump(measure().center(Number(bar.current!.dataset.at)));
    settle();
    const watch = new ResizeObserver(settle);
    watch.observe(bar.current!);
    return () => {
      watch.disconnect();
      it.stop();
    };
    // oxlint-disable-next-line react/exhaustive-deps
  }, [count]);
  useEffect(() => {
    if (!held.current) lens.current?.move(measure().center(here), "released");
    // oxlint-disable-next-line react/exhaustive-deps
  }, [here]);

  const over = (e: PointerEvent) => {
    const { width, item, high, left, top } = size.current;
    const x = e.clientX - left;
    const at = Math.max(0, Math.min(count - 1, Math.floor((x - INSET) / item)));
    // It keeps to where on the drop the finger came down.
    const wish = x + (held.current?.from ?? 0);
    const inside = Math.max(item / 2, Math.min(width - item / 2, wish));
    const to = inside + band(wish - inside, GIVES);
    // A finger that left the bar by more than the bar is high wants nothing of it any more.
    const away = e.clientY < top - high || e.clientY > top + 2 * high;
    return { x, at, to, away };
  };
  const end = (e: PointerEvent, take: boolean) => {
    if (!held.current) return;
    const { at, away } = over(e);
    const taken = take && !away;
    held.current = null;
    lens.current!.lift(false);
    lens.current!.move(measure().center(taken ? at : here), "released");
    if (taken) p.go(p.items[at]!.to);
  };
  return (
    <nav aria-label={p.label} className="min-w-0 flex-1">
      <div
        ref={bar}
        data-glass-host=""
        data-at={here}
        className={cn("flex h-[3.875rem] touch-none rounded-full p-1 select-none", floats)}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const { center } = measure();
          const { x, at } = over(e);
          held.current = { from: center(at) - x, at };
          lens.current!.lift(true);
          lens.current!.move(center(at), "released");
        }}
        onPointerMove={(e) => held.current && lens.current!.move(over(e).to, "dragged")}
        onPointerUp={(e) => end(e, true)}
        onPointerCancel={(e) => end(e, false)}
      >
        <Still />
        <i ref={drop} aria-hidden className="drop inset-y-1 left-0" />
        {p.items.map((i) => (
          <button
            key={i.to}
            type="button"
            aria-current={i.to === p.at ? "page" : undefined}
            // A finger or a mouse was answered as it came up; this is for a key or a screen reader.
            onClick={(e) => e.detail === 0 && p.go(i.to)}
            className="relative z-10 min-w-0 flex-1 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span data-seen="" className="seen flex flex-col items-center gap-[0.1875rem]">
              {i.icon}
              <span className="text-[0.6875rem] leading-none font-medium">{i.text}</span>
            </span>
          </button>
        ))}
      </div>
    </nav>
  );
}
