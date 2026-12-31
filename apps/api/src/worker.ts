// What is deployed: the Worker, and beside it the object that keeps the engine's line.
import { env } from "cloudflare:workers";
import { start } from "./auth.ts";
import type { Env } from "./env.ts";

// What is costly to build is built here, where the Worker starts.
await start(env as unknown as Env);

export { default } from "./index.ts";
export { Hub } from "./hub.ts";
