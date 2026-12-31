// What the Worker does where it starts: it builds Better Auth there, asking the database nothing,
// and does not start without what Better Auth signs with.
import { expect, it } from "vite-plus/test";
import { start } from "../src/auth.ts";
import type { Env } from "../src/env.ts";
import { BETTER_AUTH_SECRET, ORIGIN } from "./worker.ts";

/** A database that may not be asked anything, as none may where a Worker starts. */
const untouched = new Proxy(
  {},
  {
    get: (_, name) => {
      throw new Error(`the database was asked (${String(name)}) where the Worker starts`);
    },
  },
) as D1Database;
const env = (secret: string) =>
  ({ DB: untouched, ORIGIN, RP_ID: "sunshine.test", BETTER_AUTH_SECRET: secret }) as Env;

it("builds Better Auth and asks the database nothing", async () => {
  await expect(start(env(BETTER_AUTH_SECRET))).resolves.toBeUndefined();
});

it("does not start without a secret, or with one too short to be one", async () => {
  for (const secret of ["", "short"])
    await expect(start(env(secret))).rejects.toThrow("BETTER_AUTH_SECRET");
});
