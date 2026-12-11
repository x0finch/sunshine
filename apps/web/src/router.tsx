import { createRouter } from "@tanstack/react-router";
import { Failed, Pending } from "./components/route-states";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  return createRouter({
    routeTree,
    scrollRestoration: true,
    defaultPreload: "intent",
    // A page whose data is not there yet shows its outline almost at once, rather than the
    // previous page for as long as the server takes; a quick answer does not flash it.
    defaultPendingComponent: Pending,
    defaultPendingMs: 100,
    defaultPendingMinMs: 300,
    defaultErrorComponent: Failed,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
