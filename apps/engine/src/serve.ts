// An engine as a process: it runs until it is told to end, and is taken for hung when it gives no sign
// of life.
import type { Engine } from "./app.ts";
import { markOf, watch } from "./watchdog.ts";

/** Seconds. Between two signs of life it does one request or one call to the console, and each call
 * to an exchange or the console is given up after 10 or 20. */
export const HANGS_AFTER = 120;

export async function serve(engine: Engine): Promise<void> {
  engine.turned = watch(HANGS_AFTER, markOf(engine.config.data));
  const end = async (): Promise<void> => {
    await engine.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void end());
  process.on("SIGINT", () => void end());
  await engine.run();
}
