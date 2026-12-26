// How the console opens (`app_start`).
import type { QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import { queries } from "./api";
import { Running } from "./machine";
import { DOORS } from "./places";

let router: AnyRouter;
let client: QueryClient;

/** Opened by its icon, which leads to the approvals (`scripts/after-build.ts`). An icon keeps the
 * address it was made with, so that stays, and where to go is decided here. */
export const launched =
  typeof window !== "undefined" &&
  document.documentElement.hasAttribute("data-app") &&
  location.pathname + location.search === "/orders" &&
  (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).type ===
    "navigate";

/** Both at once: what waits is refused to who is not signed in, and then of no matter. */
const ask = () => {
  void client.prefetchQuery(queries.me);
  void client.prefetchQuery(queries.board);
};
export const start = new Running("app_start", {
  ask,
  open_overview: () => void router.navigate({ to: "/", replace: true }),
  open_door: () => {
    const { pathname } = router.history.location;
    const setup = client.getQueryData(queries.me.queryKey)?.setup;
    void router.navigate(
      setup
        ? { to: "/setup", replace: true }
        : { to: "/login", search: { then: pathname }, replace: true },
    );
  },
});

export function begin(r: AnyRouter, c: QueryClient): void {
  router = r;
  client = c;
  if (!DOORS.includes(location.pathname)) ask();
}
