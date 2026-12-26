import { useRef, type MouseEvent, type ReactNode } from "react";
import { GlassTabBar } from "@/glass/glass-tab-bar";
import type { Place } from "@/places";
import { NAV } from "./opening";

/** How far off the bar a finger may be and still mean it, in px. */
const FAR = 40;

/** The bar. The library's says where one goes to; that the place already open was pressed as well,
 * which leads to its start, is heard here. */
export function NavBar(p: {
  at: Place;
  go: (to: Place) => void;
  /** What stands on a place's sign. */
  mark?: Partial<Record<Place, ReactNode>>;
}) {
  const was = useRef(p.at);
  /** The finger left the bar before it was lifted: it changed its mind. The library would go there. */
  const slidOff = useRef(false);
  const again = (e: MouseEvent<HTMLElement>) => {
    const tab = (e.target as Element).closest("[role=tab]");
    if (!e.isTrusted || !tab) return;
    const [to] = NAV[[...e.currentTarget.querySelectorAll("[role=tab]")].indexOf(tab)]!;
    if (to === (e.detail === 0 ? p.at : was.current)) p.go(to);
  };
  return (
    <nav
      aria-label="主导航"
      className="min-w-0 flex-1"
      onPointerDownCapture={(e) => {
        was.current = p.at;
        slidOff.current = false;
        const { top, bottom } = e.currentTarget.getBoundingClientRect();
        const lifted = ({ clientY: y }: PointerEvent) => {
          slidOff.current = y < top - FAR || y > bottom + FAR;
        };
        addEventListener("pointerup", lifted, { capture: true, once: true });
      }}
      onClickCapture={again}
    >
      <GlassTabBar
        aria-label="页面"
        value={p.at}
        onValueChange={(to) => !slidOff.current && p.go(to)}
        className="[--tab-bar-accent:var(--info)]"
        items={NAV.map(([to, text, Icon]) => ({
          value: to,
          label: text,
          icon: (
            <span className="relative grid place-items-center">
              <Icon strokeWidth={1.9} className="size-6" />
              {p.mark?.[to]}
            </span>
          ),
        }))}
      />
    </nav>
  );
}
