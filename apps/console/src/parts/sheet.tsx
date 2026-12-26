import { Button } from "@sunshine/kit/button";
import { Drawer } from "@sunshine/kit/drawer";
import { cn } from "@sunshine/kit/utils";
import { CircleAlert, Fingerprint, X, type LucideIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "@tanstack/react-router";
import { Running, useStateOf } from "@/machine";
import { floats, Pane } from "./glass";

/** iOS lays its keyboard over what is fixed at the lower edge: how much of it is covered now. */
function useKeyboard(open: boolean) {
  useEffect(() => {
    const seen = window.visualViewport;
    if (!open || !seen) return;
    const root = document.documentElement;
    const measure = () => {
      const under = Math.max(0, innerHeight - seen.height - seen.offsetTop);
      root.style.setProperty("--keyboard", `${under}px`);
    };
    measure();
    seen.addEventListener("resize", measure);
    seen.addEventListener("scroll", measure);
    return () => {
      seen.removeEventListener("resize", measure);
      seen.removeEventListener("scroll", measure);
      root.style.removeProperty("--keyboard");
    };
  }, [open]);
}

/** Lets a sheet grow and shrink to what it holds, whatever changed in it. CSS does not animate a height
 * that follows its content, so the new one is measured before it is painted and led up to. */
function flows(inner: HTMLElement | null) {
  if (!inner) return;
  const sheet = inner.parentElement!;
  let was = 0;
  let going: Animation | undefined;
  const changed = new MutationObserver(() => {
    const from = going ? sheet.offsetHeight : was;
    const at = going?.currentTime ?? null;
    going?.cancel();
    const to = sheet.offsetHeight;
    if (going && to === was) {
      // Something else changed, such as the seconds left: it goes on as it was.
      going.play();
      going.currentTime = at;
      return;
    }
    going = undefined;
    was = to;
    if (!from || from === to || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const it = sheet.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: 400,
      easing: getComputedStyle(sheet).getPropertyValue("--sheet-spring"),
    });
    going = it;
    it.onfinish = () => {
      if (going === it) going = undefined;
    };
  });
  changed.observe(inner, { childList: true, characterData: true, subtree: true });
  // What is no change of the content, such as the keyboard, is followed at once.
  const sized = new ResizeObserver(() => {
    if (!going) was = sheet.offsetHeight;
  });
  sized.observe(sheet);
  return () => {
    changed.disconnect();
    sized.disconnect();
    going?.cancel();
  };
}

/** Set where a page has already let go of a sheet that is still on its way down. */
const Leaving = createContext<(() => void) | null>(null);
/** Keeps a sheet that a page shows or leaves out, until it has gone down. */
export function Sheets({ children }: { children: ReactNode }) {
  const [kept, keep] = useState(children);
  if (children && children !== kept) keep(children);
  // One asked for while the last still goes down is a new one, not the last with what it said.
  const shown = !!children;
  const [now, setNow] = useState({ shown, nth: 0 });
  if (now.shown !== shown) setNow({ shown, nth: now.nth + (shown ? 1 : 0) });
  return (
    <Leaving value={children ? null : () => keep(null)}>
      <Fragment key={now.nth}>{kept}</Fragment>
    </Leaving>
  );
}

interface Sheet {
  open: boolean;
  /** Left out where only a button of its own may close it. */
  onClose?: () => void;
  title: string;
  /** A button that closes it, before the title. */
  close?: boolean;
  /** A picture over the title. */
  art?: ReactNode;
  /** What is done rarely, beside the title. */
  beside?: ReactNode;
  children?: ReactNode;
  /** What to do, under the words that scroll. */
  foot?: ReactNode;
}
/** The one way a page asks something or shows more of it: glass that rises from the lower edge, and
 * goes back when pulled down. */
export function Sheet(p: Sheet) {
  const leaving = useContext(Leaving);
  const asked = p.open && !leaving;
  // Going down it still says what it said.
  const [said, say] = useState(p);
  if (asked && said !== p) say(p);
  const it = asked ? p : said;
  const { history } = useRouter();
  const [sheet] = useState(() => new Running("sheet"));
  const state = useStateOf(sheet);
  const may_close = !!it.onClose;
  useLayoutEffect(() => sheet.does({ tell_page: () => it.onClose!(), let_go: () => leaving?.() }));
  useLayoutEffect(() => {
    if (asked) sheet.send("ASKED");
    else if (sheet.state === "open") sheet.send("DROPPED");
  }, [sheet, asked]);
  const open = state === "open";
  useEffect(() => {
    if (!open) return;
    return history.block({
      enableBeforeUnload: false,
      blockerFn: ({ action }) => {
        if (action !== "BACK" && action !== "GO") return false;
        sheet.send("PUT_AWAY", { may_close });
        return true;
      },
    });
  }, [history, open, sheet, may_close]);
  useKeyboard(open);
  return (
    <Drawer.Root
      open={open}
      onOpenChange={(o) => !o && sheet.send("PUT_AWAY", { may_close })}
      onOpenChangeComplete={(o) => !o && sheet.send("DOWN")}
      disablePointerDismissal={!it.onClose}
    >
      <Drawer.Portal>
        <Drawer.Backdrop className="sheet-dim" />
        <Drawer.Viewport>
          <Drawer.Popup data-glass-host="" className={cn("sheet", floats)}>
            <Pane />
            <div ref={flows} className="relative flex min-h-0 grow flex-col">
              {it.onClose && (
                <i
                  aria-hidden
                  className="absolute top-1.5 left-1/2 h-1 w-15 -translate-x-1/2 rounded-full bg-title/25"
                />
              )}
              {it.art && <div className="px-6 pt-9 pb-2">{it.art}</div>}
              <div
                className={cn(
                  "flex gap-2.5 pb-1",
                  it.close
                    ? "items-center px-4 pt-5 text-center"
                    : cn("items-start pr-5 pl-6", it.art ? "pt-4" : "pt-7"),
                )}
              >
                {it.close && (
                  <Drawer.Close
                    aria-label="关闭"
                    className="flex size-11 shrink-0 items-center justify-center rounded-full bg-secondary text-title outline-none focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
                  >
                    <X className="size-5" />
                  </Drawer.Close>
                )}
                <Drawer.Title className="flex-1 text-[1.0625rem] leading-snug font-semibold wrap-anywhere text-title">
                  {it.title}
                </Drawer.Title>
                {it.beside}
              </div>
              {it.children && (
                <div className="min-h-0 overflow-y-auto overscroll-contain px-6 pt-3 pb-1 text-[0.9375rem]">
                  {it.children}
                </div>
              )}
              <div className="mt-auto flex flex-col gap-2.5 px-4 pt-6 pb-[max(1rem,env(safe-area-inset-bottom)-0.5rem)] empty:p-0 empty:pb-[max(1.5rem,env(safe-area-inset-bottom)-0.5rem)]">
                {it.foot}
              </div>
            </div>
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

/** One of the few things beside a sheet's title. */
export const Aside = (p: {
  icon: LucideIcon;
  label: string;
  danger?: boolean;
  onClick: () => void;
}) => (
  <button
    type="button"
    aria-label={p.label}
    onClick={p.onClick}
    className={cn(
      "-mt-2 flex size-10 shrink-0 items-center justify-center rounded-full bg-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring active:opacity-70",
      p.danger ? "text-loss" : "text-title",
    )}
  >
    <p.icon className="size-[1.125rem]" />
  </button>
);

/** A button at the foot of a sheet. The fingerprint stands on what the passkey signs. */
export function Do(p: {
  children: ReactNode;
  onClick?: () => void;
  form?: string;
  second?: boolean;
  danger?: boolean;
  signs?: boolean;
  /** As high as the slide it stands for. */
  tall?: boolean;
  disabled?: boolean;
}) {
  return (
    <Button
      type={p.form ? "submit" : "button"}
      form={p.form}
      variant={p.second ? "secondary" : p.danger ? "destructive" : "default"}
      disabled={p.disabled}
      onClick={p.onClick}
      className={p.tall ? "h-16! text-[1.0625rem]!" : "h-13! text-base!"}
    >
      {p.signs && <Fingerprint className="size-[1.1875rem]!" />}
      {p.children}
    </Button>
  );
}
/** Why it did not work, or cannot: for what must not go away by itself. The rest is a toast. */
export const Why = ({ children }: { children: ReactNode }) => (
  <p
    role="alert"
    className="flex items-center gap-2.5 rounded-[1.375rem] bg-destructive/12 px-4 py-2.5 text-sm text-destructive"
  >
    <CircleAlert className="size-[1.0625rem] shrink-0" />
    {children}
  </p>
);
