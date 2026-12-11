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
