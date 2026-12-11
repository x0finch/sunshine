// TanStack Start's options for the whole console (picked up by name from `src/start.ts`).
import { createStart } from "@tanstack/react-start";
import { serverFetch } from "./lib/server-fetch";

export const startInstance = createStart(() => ({ serverFns: { fetch: serverFetch } }));
