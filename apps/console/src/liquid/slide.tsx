import { useEffect, useLayoutEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { Lens, stretch } from "./lens";

/** Points the thumb stands clear of the track, and what it measures across. */
const [INSET, THUMB] = [4, 56];
/** Points the thumb grows by under a finger. */
const GROWS = 4;
/** A finger that moved less than this tapped. */
const TAP = 6;
/** The share of the way that counts as the end. A quick flick from the middle does not. */
const END = 0.97;

/** Slides to do one thing that must not happen by accident. It acts when the finger lets go at the
 * end, never before: only then does a browser count it as a person's doing and open the passkey.
 * Apple asks that a gesture is not the only way, so a tap calls `onTap`, which shows a button. */
export function LiquidSlide(p: {
  /** What it does, for a screen reader; or what it is at. */
  label: string;
  children: ReactNode;
  icon: ReactNode;
  /** The thumb is kept at the end, while what it began goes on and once that is done. */
  gone: boolean;
  disabled: boolean;
  /** Returns whether it began. */
  onEnd: () => boolean;
  onTap: () => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLButtonElement>(null);
  const lens = useRef<Lens>(null);
  const way = useRef(1);
  const held = useRef<{ from: number; at: number } | null>(null);
  const slid = useRef(false);

  useLayoutEffect(() => {
    const it = new Lens((at, up, speed) => {
      const [along, across] = stretch(speed * up);
      const grown = 1 + (GROWS / THUMB) * up;
      thumb.current!.style.transform = `translateX(${at}px) scale(${grown * along}, ${grown * across})`;
      const { style } = track.current!;
      style.setProperty("--up", String(Math.max(0, Math.min(1, up))));
      style.setProperty("--at", `${at}px`);
      style.setProperty("--way", String(Math.max(0, Math.min(1, at / way.current))));
    });
    lens.current = it;
    const watch = new ResizeObserver(() => {
      way.current = Math.max(1, track.current!.clientWidth - 2 * INSET - THUMB);
      it.jump(track.current!.dataset.gone ? way.current : 0);
    });
    watch.observe(track.current!);
    return () => {
      watch.disconnect();
      it.stop();
    };
  }, []);
  useEffect(() => {
    if (!held.current) lens.current?.move(p.gone ? way.current : 0, "released");
  }, [p.gone]);
  useEffect(() => {
    // It can be taken away under the finger, as when the engine goes.
    if (!p.disabled || !held.current) return;
    held.current = null;
    lens.current?.lift(false);
    lens.current?.move(0, "released");
  }, [p.disabled]);

  const to = (e: PointerEvent) =>
    Math.max(0, Math.min(way.current, held.current!.at + e.clientX - held.current!.from));
  const end = (e: PointerEvent, take: boolean) => {
    if (!held.current) return;
    const done = take && to(e) >= END * way.current;
    held.current = null;
    lens.current!.lift(false);
    // Where the browser does not take a slide for a person's doing, it would refuse the passkey.
    if (done && navigator.userActivation?.isActive === false) return p.onTap();
    lens.current!.move(done && p.onEnd() ? way.current : 0, "released");
  };
  return (
    <div
      ref={track}
      data-gone={p.gone || undefined}
      // The sheet it stands in would take a finger that strays down for a wish to close it.
      data-base-ui-swipe-ignore=""
      className="slide relative h-16 rounded-full select-none"
    >
      <i aria-hidden className="slide-fill" />
      <span
        aria-hidden
        className={
          p.gone
            ? "absolute inset-0 flex items-center justify-center text-[1.0625rem] font-medium text-primary-foreground"
            : "slide-words absolute inset-0 flex items-center justify-center pl-14 text-[1.0625rem] font-medium text-muted-foreground"
        }
      >
        {p.children}
      </span>
      <button
        ref={thumb}
        type="button"
        aria-label={p.label}
        disabled={p.disabled || p.gone}
        className="thumb inset-y-1 left-1 flex w-14 touch-none items-center justify-center text-title outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:relative [&_svg]:size-6"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          slid.current = false;
          held.current = { from: e.clientX, at: lens.current!.at.value };
          lens.current!.lift(true);
        }}
        onPointerMove={(e) => {
          if (!held.current) return;
          if (Math.abs(e.clientX - held.current.from) > TAP) slid.current = true;
          lens.current!.move(to(e), "dragged");
        }}
        onPointerUp={(e) => end(e, true)}
        onPointerCancel={(e) => end(e, false)}
        onClick={() => {
          if (!slid.current) p.onTap();
          slid.current = false;
        }}
      >
        {p.icon}
      </button>
    </div>
  );
}
