// A page that shows what runs now reads its data again on a timer, so an open page does not
// keep showing an old heartbeat or miss a host that went silent. Nothing is read while the
// page is hidden; the layout reads again when it comes back (routes/_authed.tsx).
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

export const REFRESH_MS = 15_000;

export function useRefresh(ms: number = REFRESH_MS): void {
  const router = useRouter();
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void router.invalidate();
    }, ms);
    return () => window.clearInterval(id);
  }, [router, ms]);
}

/** While something waits on a holder, the page reads again this often, for at most this long. */
export const PENDING_MS = 3_000;
export const PENDING_FOR_MS = 180_000;

/**
 * Whether a page waiting on a holder reads again now: only while something is pending, the page
 * is shown, and not for longer than `PENDING_FOR_MS`, so a holder that never answers does not
 * keep the console's machine from going to sleep.
 */
export function pollsNow(pending: boolean, visible: boolean, since: number, now: number): boolean {
  return pending && visible && now - since < PENDING_FOR_MS;
}

/**
 * Reads the page again every few seconds while `waitingOn` names something, as `pollsNow` says.
 * A different `waitingOn` (a key added, one answered) starts the wait afresh.
 */
export function useRefreshWhile(waitingOn: string): void {
  const router = useRouter();
  useEffect(() => {
    if (waitingOn === "") return;
    const since = Date.now();
    const id = window.setInterval(() => {
      const visible = document.visibilityState === "visible";
      if (pollsNow(true, visible, since, Date.now())) void router.invalidate();
      else if (Date.now() - since >= PENDING_FOR_MS) window.clearInterval(id);
    }, PENDING_MS);
    return () => window.clearInterval(id);
  }, [router, waitingOn]);
}
