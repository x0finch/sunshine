import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { ApiError } from "./api";
import { Failed } from "./parts/frame";
import { routeTree } from "./routeTree.gen";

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
        retry: (count, e) => count < 2 && !(e instanceof ApiError && e.status < 500),
      },
    },
  });
  return createRouter({
    routeTree,
    scrollRestoration: true,
    defaultErrorComponent: Failed,
    Wrap: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
