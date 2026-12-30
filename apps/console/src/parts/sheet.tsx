import { GlassButton } from "@/glass/glass-button";
import { Button } from "@/parts/controls";
import { Drawer } from "@sunshine/kit/drawer";
import { cn } from "@sunshine/kit/utils";
import {
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Fingerprint,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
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
 * that follows its content, so the new one is measured before it is painted and led up to. It is the
 * parent of `inner` that grows; what changes is looked for in `inner`, or in all of the parent where
 * `inner` is only a mark in it. */
export function flows(inner: HTMLElement | null, mark = false) {
  if (!inner) return;
  const sheet = inner.parentElement!;
  let was = 0;
  /** How high its first page stood. A page under it is no lower: going there and back moves nothing
   * then, and leading a height costs a phone frames. */
  let floor = 0;
  const under = (): boolean => Number(sheet.dataset.depth ?? 0) > 0;
  let going: Animation | undefined;
  const changed = new MutationObserver(() => {
    const from = going ? sheet.offsetHeight : was;
    const at = going?.currentTime ?? null;
    going?.cancel();
    sheet.style.minHeight = under() && floor ? `${floor}px` : "";
    const to = sheet.offsetHeight;
    if (!under()) floor = to;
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
  changed.observe(mark ? sheet : inner, { childList: true, characterData: true, subtree: true });
  // What is no change of the content, such as the keyboard, is followed at once.
  const sized = new ResizeObserver(() => {
    if (going) return;
    was = sheet.offsetHeight;
    if (!under()) floor = was;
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
  /** Which of its pages this is, where it has several, and how far under the first: one further
   * under comes in from the right, as a list gives way to what was chosen from it. */
  page?: { name: string; depth: number };
  /** The way to the page before, before the title. */
  back?: () => void;
}
/** Whether something over the page is open: going back closes it and leaves the page. */
export function useSheet(p: {
  asked: boolean;
  mayClose: boolean;
  tellPage: () => void;
  letGo?: () => void;
  /** On a page under its first, going back goes up one page and leaves the sheet open. */
  back?: () => void;
}) {
  const { history } = useRouter();
  const [sheet] = useState(() => new Running("sheet"));
  const { asked, mayClose } = p;
  useLayoutEffect(() => sheet.does({ tellPage: p.tellPage, letGo: () => p.letGo?.() }));
  useLayoutEffect(() => {
    if (asked) sheet.send("ASKED");
    else if (sheet.state === "open") sheet.send("DROPPED");
  }, [sheet, asked]);
  const open = useStateOf(sheet) === "open";
  const up = useRef(p.back);
  useLayoutEffect(() => {
    up.current = p.back;
  });
  useEffect(() => {
    if (!open) return;
    return history.block({
      enableBeforeUnload: false,
      blockerFn: ({ action }) => {
        if (action !== "BACK" && action !== "GO") return false;
        // Turned away, the browser is first put where it was: what goes up a page changes the
        // address, and would change that of the page before were it done at once.
        if (up.current) addEventListener("popstate", () => up.current?.(), { once: true });
        else sheet.send("PUT_AWAY", { mayClose });
        return true;
      },
    });
  }, [history, open, sheet, mayClose]);
  return {
    open,
    putAway: () => sheet.send("PUT_AWAY", { mayClose }),
    down: () => sheet.send("DOWN"),
  };
}
/** One page of a sheet: its name, what it says and what to do. */
function Leaf({ it, leaves = false }: { it: Sheet; leaves?: boolean }) {
  // The sheet is named by the page that stays.
  const Name = leaves ? "div" : Drawer.Title;
  return (
    <>
      {it.art && <div className="px-6 pt-9 pb-2">{it.art}</div>}
      <div
        className={cn(
          "flex gap-2.5 pb-1",
          it.close || it.back
            ? "items-center px-4 pt-5 text-center"
            : cn("items-start pr-5 pl-6", it.art ? "pt-4" : "pt-7"),
        )}
      >
        {it.close && (
          <Drawer.Close
            render={<GlassButton className="size-11! px-0! [&_svg]:size-5!" />}
            aria-label="关闭"
          >
            <X />
          </Drawer.Close>
        )}
        {it.back && (
          <GlassButton
            aria-label="返回"
            onClick={it.back}
            className="size-11! px-0! [&_svg]:size-5!"
          >
            <ChevronLeft />
          </GlassButton>
        )}
        <Name className="flex-1 text-[1.0625rem] leading-snug font-semibold wrap-anywhere text-title">
          {it.title}
        </Name>
        {/* As wide as the way back, so that the title stands in the middle. */}
        {it.back && !it.beside && <i aria-hidden className="w-11" />}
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
    </>
  );
}

/** The one way a page shows more of it, or takes something down: glass that rises from the lower edge, and
 * goes back when pulled down. */
export function Sheet(p: Sheet) {
  const leaving = useContext(Leaving);
  const asked = p.open && !leaving;
  // Going down it still says what it said.
  const [said, say] = useState(p);
  if (asked && said !== p) say(p);
  const it = asked ? p : said;
  const { open, putAway, down } = useSheet({
    asked,
    mayClose: !!it.onClose,
    tellPage: () => it.onClose!(),
    letGo: () => leaving?.(),
    back: it.back,
  });
  useKeyboard(open);
  const [pages] = useState(() => new Running("sheetPages"));
  const move = useStateOf(pages);
  /** The page drawn last, and the one that gives way: it stays as it is, and is not made anew to
   * leave, for as long as that takes. */
  const [leaves, setLeaves] = useState<{ now: Sheet; gone: Sheet | null }>({ now: it, gone: null });
  if (leaves.now !== it) {
    const { now } = leaves;
    const other = !!now.page && !!it.page && now.page.name !== it.page.name;
    setLeaves({ now: it, gone: other ? now : leaves.gone });
  }
  const { gone } = leaves;
  const arrived = () => {
    pages.send("ARRIVED");
    setLeaves((all) => ({ ...all, gone: null }));
  };
  const last = useRef(it);
  const [name, depth] = [it.page?.name, it.page?.depth ?? 0];
  useLayoutEffect(() => {
    const before = last.current;
    if (!before.page || name === undefined || before.page.name === name) return;
    pages.send(depth >= before.page.depth ? "WENT_DEEPER" : "WENT_BACK");
    // Where nothing moves, nothing ends: it is there at once.
    // oxlint-disable-next-line react/set-state-in-effect
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) arrived();
    // oxlint-disable-next-line react/exhaustive-deps
  }, [name, depth, pages]);
  // After the above, which goes by the page as it was drawn last.
  useLayoutEffect(() => {
    last.current = it;
  });
  return (
    <Drawer.Root
      open={open}
      onOpenChange={(o) => !o && putAway()}
      onOpenChangeComplete={(o) => {
        if (!o) return down();
        // On its way up its buttons took what they passed for what is under them. The glass looks
        // again when the window changes.
        dispatchEvent(new Event("resize"));
      }}
      disablePointerDismissal={!it.onClose}
    >
      <Drawer.Portal>
        <Drawer.Backdrop className="sheet-dim" />
        <Drawer.Viewport>
          <Drawer.Popup
            data-glass-host=""
            data-depth={depth}
            // One with pages stands at half the screen at least, as a sheet of iOS does at its
            // medium height: a page that holds little is not cramped, and the next moves it less.
            className={cn(
              "sheet",
              floats,
              "outline-none! ring-0!",
              it.page && "min-h-[min(26rem,52svh)]",
            )}
          >
            <Pane />
            <div ref={flows} className="relative flex min-h-0 grow flex-col overflow-x-clip">
              {it.onClose && (
                <i
                  aria-hidden
                  className="absolute top-1.5 left-1/2 h-1 w-15 -translate-x-1/2 rounded-full bg-title/25"
                />
              )}
              {/* By its page's name: the one that gives way is the same it was, only told to leave. */}
              {gone && gone.page!.name !== name && (
                <div
                  key={gone.page!.name}
                  aria-hidden
                  inert
                  className="sheet-leaf-out"
                  data-move={move}
                >
                  <Leaf it={gone} leaves />
                </div>
              )}
              <div
                key={name}
                className="sheet-leaf"
                data-move={move}
                onAnimationEnd={(e) => e.target === e.currentTarget && arrived()}
              >
                <Leaf it={it} />
              </div>
            </div>
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

/** What can be chosen in a sheet, a group to a kind, with a line between two groups. */
export const Acts = ({ children }: { children: ReactNode }) => (
  <div className="-mx-2 border-t border-title/8 py-1.5 first:border-t-0 first:pt-0 last:pb-0 empty:hidden">
    {children}
  </div>
);
/** One of them. What only shows more says so with an arrow; what does something asks first. */
export const Act = (p: {
  icon: LucideIcon;
  danger?: boolean;
  shows?: boolean;
  onClick: () => void;
  children: ReactNode;
}) => (
  <button
    type="button"
    onClick={p.onClick}
    className={cn(
      "flex h-12 w-full cursor-pointer items-center gap-3.5 rounded-2xl px-2 text-left text-[0.9375rem] active:bg-title/6",
      p.danger && "text-loss",
    )}
  >
    <p.icon className="size-[1.1875rem] shrink-0" strokeWidth={1.9} />
    <span className="min-w-0 flex-1 truncate">{p.children}</span>
    {p.shows && <ChevronRight aria-hidden className="size-4 shrink-0 text-faint" />}
  </button>
);

/** One of the few things beside a sheet's title. */
export const Aside = (p: {
  icon: LucideIcon;
  label: string;
  danger?: boolean;
  onClick: () => void;
}) => (
  <GlassButton
    aria-label={p.label}
    onClick={p.onClick}
    className={cn("-mt-2 size-10! px-0!", p.danger && "text-loss!")}
  >
    <p.icon className="size-[1.125rem]" />
  </GlassButton>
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
      size="lg"
      {...(p.signs && { icon: <Fingerprint />, iconPosition: "start" })}
      className={p.tall ? "h-14! w-full" : "w-full"}
    >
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
