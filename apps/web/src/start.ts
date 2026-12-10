import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";
import { databaseTrouble, inWords } from "./lib/database-trouble.ts";

// Start adds this itself only when the app has no `src/start.ts`. The allowed origin is the
// console's own public address, the one Better Auth also trusts.
const csrf = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
  origin: (value) => {
    const url = process.env.BETTER_AUTH_URL;
    return url !== undefined && url !== "" && value === new URL(url).origin;
  },
});

// A database that cannot be used at all reaches the browser as one of two fixed messages,
// which the page puts in words (`errorText`); the cause is for the console's log.
const databaseTroubleInWords = createMiddleware({ type: "function" }).server(async ({ next }) => {
  try {
    return await next();
  } catch (e) {
    if (databaseTrouble(e) !== null) console.error("db:", e instanceof Error ? e.message : e);
    throw inWords(e);
  }
});

// The console is a single-page app on the Workers free plan: rendering a page on the server
// would spend the 10 ms CPU budget on every navigation. Routes run their beforeLoad and loader
// in the browser; only server functions, API routes and MCP reach the Worker.
export const startInstance = createStart(() => ({
  defaultSsr: false,
  requestMiddleware: [csrf],
  functionMiddleware: [databaseTroubleInWords],
}));
