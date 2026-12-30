// The slide that stands for a yes where the passkey follows: an order signed, a version put on.
import { useRef, useState } from "react";
import { GlassSlideToConfirm } from "@/glass/glass-slide-to-confirm";
import { Do } from "./sheet";

/** The slide is at its end before the finger has left it, and a browser asks for a passkey only once
 * it has: https://html.spec.whatwg.org/multipage/interaction.html#activation-triggering-input-event */
const lifted = () =>
  new Promise<number>((done) => {
    const go = new AbortController();
    const end = (e: Event) => (go.abort(), done((e as PointerEvent).clientX));
    for (const e of ["pointerup", "pointercancel"])
      addEventListener(e, end, { capture: true, signal: go.signal });
  });
/** How much of the way the finger must have gone when it leaves. The slide itself takes less for
 * enough, and a flick from half the way: what is signed takes the whole way and nothing else. */
const WHOLE = 0.98;

/** Slid to its end, and only there, it does what it stands for. `sign` resolves once that is done and
 * raises when it is not: the thumb goes back then, to be slid again. Apple wants no gesture to be the
 * only way, so a tap on the thumb puts a button in its place. */
export function SlideToSign(p: {
  children: string;
  /** In place of the words while it is at work. */
  doing?: string;
  done: string;
  /** What the button says that a tap puts in the slide's place. */
  tap: string;
  disabled?: boolean;
  sign: () => Promise<void>;
}) {
  const [tapped, setTapped] = useState(false);
  /** The finger on the slide, where it came down, and when it leaves. */
  const pressed = useRef<{ x: number; way: number; until: Promise<number> } | null>(null);
  if (tapped)
    return (
      <Do signs tall disabled={p.disabled} onClick={() => void p.sign().catch(() => {})}>
        {p.doing ?? p.tap}
      </Do>
    );
  return (
    <div
      // Slid over, it is never the start of pulling down a sheet around it.
      data-base-ui-swipe-ignore=""
      onPointerDownCapture={(e) => {
        const thumb = e.currentTarget.querySelector("[data-glass-slide=thumb]");
        const track = thumb?.parentElement;
        const way = thumb && track ? track.clientWidth - thumb.clientWidth : 0;
        pressed.current = { x: e.clientX, way, until: lifted() };
      }}
      onClick={(e) => {
        const moved = Math.abs(e.clientX - (pressed.current?.x ?? -99));
        if (!p.disabled && moved < 4) setTapped(true);
      }}
    >
      <GlassSlideToConfirm
        size="lg"
        disabled={p.disabled}
        pendingLabel={p.doing ?? ""}
        successLabel={p.done}
        fillClassName="bg-primary text-primary-foreground"
        className="w-full"
        onConfirm={async () => {
          const finger = pressed.current;
          pressed.current = null;
          // Without a finger it was the keyboard, which has no way to go.
          if (finger) {
            const leftAt = await finger.until;
            if (leftAt - finger.x < finger.way * WHOLE) throw new Error("stopped short");
          }
          await p.sign();
        }}
      >
        {p.children}
      </GlassSlideToConfirm>
    </div>
  );
}
