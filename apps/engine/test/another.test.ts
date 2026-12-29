// An exchange is an entry added: one with keys of other names and number is put among the capabilities, and
// the engine runs it as it is. In a process of its own, for the lists are read as they load.
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("another exchange, with three keys of its own names, needs nothing changed", async () => {
  const scenes = fileURLToPath(new URL("another/scenes.ts", import.meta.url));
  const command = ["bun", "test", "--timeout", "60000", scenes];
  const run = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [said, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
  expect(code === 0 ? "" : said).toBe("");
  expect(said).toContain("4 pass");
});
