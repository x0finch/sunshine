import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { ApiError } from "./api";
import { Failed } from "./parts/page";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  const client = new QueryClient({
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
