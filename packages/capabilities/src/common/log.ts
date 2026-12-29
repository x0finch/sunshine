import { messageOf } from "./errors.ts";

type Level = "info" | "warn" | "error";
const write =
  (level: Level, name: string) =>
  (text: string, e?: unknown): void => {
    const trace = e === undefined ? "" : `\n${(e instanceof Error && e.stack) || messageOf(e)}`;
    console[level](`${new Date().toISOString()} ${level.toUpperCase()} ${name}: ${text}${trace}`);
  };
export const logger = (name: string) => ({
  info: write("info", name),
  warn: write("warn", name),
  error: write("error", name),
});
