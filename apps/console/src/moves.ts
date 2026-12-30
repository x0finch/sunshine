// Going from page to page: `pageMove` says how it is drawn, the browser's history where one was.
import type { AnyRouter, ParsedLocation, RouterHistory } from "@tanstack/react-router";
import { Running } from "./machine";
import { isPlace, type Place } from "./places";

const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
export const moves = new Running("pageMove", {
  scrollToTop: () => scrollTo({ top: 0, behavior: calm() ? "auto" : "smooth" }),
});

/** Said with a page that takes another's place because one went back from that one. */
interface Went {
  wentBack?: boolean;
}
const WENT: Went = { wentBack: true };
/** The pages behind this one, by their place in the browser's history. */
const trail = new Map<number, string>();
/** How each place of the bar was left, such as with the list of what is done. */
const left = new Map<string, string>();
const indexOf = (l: { state: unknown }) => (l.state as { __TSR_index: number }).__TSR_index;

/** Every visit of a place of the bar is the same page, wherever one came from. */
export const scrollKey = (l: ParsedLocation): string =>
  isPlace(l.pathname) ? l.href : (l.state.__TSR_key ?? l.href);

/** What the browser is told of the move: a kind that `styles.css` draws, or to draw nothing. */
export const drawnAs = (): string[] | false =>
  !calm() && ["forward", "back"].includes(moves.state) ? [moves.state] : false;

export function followMoves(router: AnyRouter, moved: () => void): void {
  const history: RouterHistory = router.history;
  let here = history.location;
  // A swipe from the edge of the screen: the phone has slid the page away itself.
  let browserDrewIt = false;
  addEventListener(
    "popstate",
    (e: PopStateEvent & { hasUAVisualTransition?: boolean }) =>
      (browserDrewIt = e.hasUAVisualTransition === true),
    // Before the router, which hears of it too.
    { capture: true },
  );
  // A page that gives way before it has come in is no fault: the browser drops the move that was
  // under way and says so by turning its promise down, which nobody waits for.
  addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
    const { name, message } = Object(e.reason) as { name?: string; message?: string };
    if (name === "AbortError" && message?.includes("Transition was skipped")) e.preventDefault();
  });
  const keep = () => {
    trail.set(indexOf(here), here.pathname);
    if (isPlace(here.pathname)) left.set(here.pathname, here.href);
  };
  keep();
  history.subscribe(({ location, action }) => {
    const [from, to] = [here.pathname, location.pathname];
    here = location;
    keep();
    const guards = { browserDrewIt };
    browserDrewIt = false;
    if (from === to) return;
    const opened = action.type === "PUSH" || action.type === "FORWARD";
    const wentBack = !opened && !(action.type === "GO" && action.index > 0);
    // One that stands for the page before it has no way back to that one: it is there at once. Only
    // the way up from a page with nothing behind it is a page replaced and yet gone back from.
    const stoodFor = action.type === "REPLACE" && !(location.state as Went).wentBack;
    if (opened ? isPlace(to) : isPlace(from)) moves.send("SWITCHED");
    else if (stoodFor) moves.send("REPLACED");
    else moves.send(wentBack ? "WENT_BACK" : "OPENED", guards);
    moved();
  });
  router.subscribe("onRendered", () => moves.state !== "still" && moves.send("ARRIVED"));
}

/** To the page one came from; where there is none, as after a message, to the one above. */
export function goBack(router: AnyRouter, above: string): void {
  if (router.history.canGoBack()) router.history.back();
  else void router.navigate({ to: above, replace: true, state: (s) => ({ ...s, ...WENT }) });
}

/** A press on the bar, `at` being the place that is open. */
export function goTo(router: AnyRouter, at: Place, to: Place): void {
  if (at !== to) return void router.navigate({ href: left.get(to) ?? to });
  const { pathname, state } = router.history.location;
  if (pathname === to) return moves.send("PRESSED_HERE");
  const now = indexOf({ state });
  let i = now - 1;
  while (i >= 0 && trail.has(i) && !isPlace(trail.get(i)!)) i--;
  if (trail.get(i) === to) router.history.go(i - now);
  else void router.navigate({ to, replace: true, state: (s) => ({ ...s, ...WENT }) });
}
