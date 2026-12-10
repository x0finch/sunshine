import { createStart } from "@tanstack/react-start";

// The console is a single-page app on the Workers free plan: rendering a page on the
// server would spend the 10 ms CPU budget on every navigation. Routes run their
// beforeLoad and loader in the browser; only server functions, API routes and MCP
// reach the Worker.
export const startInstance = createStart(() => ({
  defaultSsr: false,
}));
