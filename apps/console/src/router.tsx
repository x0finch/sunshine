import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { ApiError } from "./api";
import { followMoves, drawnAs, scrollKey } from "./moves";
import { Failed } from "./parts/frame";
import { followVersion, version } from "./parts/fresh";
import { routeTree } from "./routeTree.gen";
import { begin } from "./begin";

export function getRouter() {
  const client: QueryClient = new QueryClient({
    // Signed out from elsewhere, or removed: the page asks who this is and goes to the sign-in.
    queryCache: new QueryCache({
      onError: (e, q) => {
        if (e instanceof ApiError && e.status === 401 && q.queryKey[0] !== "me")
          void client.invalidateQueries({ queryKey: ["me"] });
      },
    }),
    defaultOptions: {
      queries: {
        refetchInterval: 3000,
        staleTime: 1000,
        // A page one comes back to is there at once, and so as long as it was left.
        gcTime: 30 * 60_000,
        retry: (count, e) => count < 2 && !(e instanceof ApiError && e.status < 500),
      },
    },
  });
  const router = createRouter({
    routeTree,
    context: { client },
    scrollRestoration: true,
    getScrollRestorationKey: scrollKey,
    defaultViewTransition: { types: drawnAs },
    // As the finger comes down, what it will open is read.
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultErrorComponent: Failed,
    Wrap: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  // The shell is built where there is no window.
  if (typeof window !== "undefined") {
    followVersion();
    followMoves(router, () => {
      // The address it loads anew must be the one it goes to.
      router.history.flush();
      version.send("MOVED");
    });
    begin(router, client);
    // Only for the page that says there is no network; without it all else works.
    void navigator.serviceWorker?.register("/sw.js").catch(() => {});
  }
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
