import { useEffect, useLayoutEffect, useRef } from "react";
import { band, Lens, stretch } from "./lens";

/** Where the knob's middle rests, off and on, and its size flat and risen. */
const [OFF, ON] = [20.5, 42.5];
const [FLAT, RISEN] = [
  [37, 24],
  [58, 38.33],
] as const;

/** A switch whose knob turns to glass under a finger and is pulled across. */
export function Switch({ checked, set }: { checked: boolean; set: (on: boolean) => void }) {
  const knob = useRef<HTMLElement>(null);
  const lens = useRef<Lens>(null);
  const held = useRef<{ x: number; moved: boolean } | null>(null);
  const rest = checked ? ON : OFF;

  useLayoutEffect(() => {
    const it = new Lens("small", (at, up, speed) => {
      const el = knob.current;
      if (!el) return;
      const [along, across] = stretch(speed * up * 4);
      const size = (i: 0 | 1) => 1 + (RISEN[i] / FLAT[i] - 1) * up;
      el.style.transform = `translateX(${at - FLAT[0] / 2}px) scale(${size(0) * along}, ${size(1) * across})`;
      el.style.setProperty("--up", String(Math.max(0, Math.min(1, up))));
    });
    lens.current = it;
    it.jump(rest);
    return () => it.stop();
    // oxlint-disable-next-line react/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!held.current) lens.current?.move(rest, "knob");
  }, [rest]);

  const pulled = (x: number) => {
    const to = rest + x - held.current!.x;
    return to < OFF ? OFF + band(to - OFF, 12) : to > ON ? ON + band(to - ON, 12) : to;
  };
  return (
    <span className="relative inline-flex h-7 w-[3.9375rem] shrink-0 touch-none rounded-full bg-secondary transition-colors duration-250 has-checked:bg-primary has-focus-visible:ring-2 has-focus-visible:ring-ring">
      <i ref={knob} aria-hidden className="knob top-0.5 left-0 h-6 w-[2.3125rem]" />
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        onChange={(e) => {
          if (!held.current?.moved) set(e.target.checked);
          held.current = null;
        }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          held.current = { x: e.clientX, moved: false };
          lens.current!.lift(true);
        }}
        onPointerMove={(e) => {
          if (!held.current) return;
          held.current.moved ||= Math.abs(e.clientX - held.current.x) >= 4;
          if (held.current.moved) lens.current!.move(pulled(e.clientX), "knob");
        }}
        onPointerUp={(e) => {
          lens.current!.lift(false);
          if (!held.current?.moved) return void (held.current = null);
          const on = pulled(e.clientX) > (OFF + ON) / 2;
          lens.current!.move(on ? ON : OFF, "knob");
          if (on !== checked) set(on);
          // The click that follows would turn it once more.
          setTimeout(() => (held.current = null));
        }}
        onPointerCancel={() => {
          held.current = null;
          lens.current!.lift(false);
          lens.current!.move(rest, "knob");
        }}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
      />
    </span>
  );
}
