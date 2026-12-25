import { Engine } from "./app.ts";
import { fromEnv } from "./config.ts";

const engine = new Engine(fromEnv());
const end = async (): Promise<void> => {
  await engine.close();
  process.exit(0);
};
process.on("SIGTERM", () => void end());
process.on("SIGINT", () => void end());
await engine.run();
