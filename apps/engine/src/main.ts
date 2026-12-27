import { Engine } from "./app.ts";
import { fromEnv } from "./config.ts";
import { markOf, watch } from "./watchdog.ts";

/** Seconds. Between two signs of life it does one request or one call to the console, and each call
 * to an exchange or the console is given up after 10 or 20. */
const HANGS_AFTER = 120;

const engine = new Engine(fromEnv());
engine.turned = watch(HANGS_AFTER, markOf(engine.config.data));
const end = async (): Promise<void> => {
  await engine.close();
  process.exit(0);
};
process.on("SIGTERM", () => void end());
process.on("SIGINT", () => void end());
await engine.run();
