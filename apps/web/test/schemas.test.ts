// The console's Worker build validates with schemas compiled at build time (build/schemas.ts),
// not with the signing machine's own module, which reads and compiles them when it loads. The
// two must reach the same verdict and the same message on every shared contract vector.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import * as signer from "@sunshine/signer/schema";
import { precompiledSource } from "../build/schemas.ts";

const VECTORS = new URL("../../../contracts/vectors/", import.meta.url);
const FILES = ["item.v2", "manifest", "registration.v2", "order_request", "resume", "code_bundle"];

async function precompiled(): Promise<typeof signer> {
  // Written beside the console's dependencies so that the module's imports resolve.
  const dir = new URL("../node_modules/.cache/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  const file = new URL("precompiled-schemas.mjs", dir);
  writeFileSync(file, precompiledSource());
  return import(file.href);
}

/** Every object in a vector case: the record it checks, whatever the file names that field. */
function records(name: string): unknown[] {
  const file = JSON.parse(readFileSync(new URL(`${name}.json`, VECTORS), "utf8"));
  return [...file.valid, ...file.invalid].flatMap((c: Record<string, unknown>) =>
    Object.values(c).filter((v) => typeof v === "object" && v !== null),
  );
}

test("the Worker build's schemas give the signing machine's verdict on every contract vector", async () => {
  const built = await precompiled();
  let checked = 0;
  let refused = 0;
  for (const name of FILES) {
    const ours = built.validator(name);
    const theirs = signer.validator(name);
    for (const record of records(name)) {
      const verdict = theirs(record);
      expect({ name, verdict: ours(record) }).toEqual({ name, verdict });
      expect(built.errors(ours)).toBe(signer.errors(theirs));
      checked++;
      if (!verdict) refused++;
    }
  }
  // The vectors hold both kinds, so a validator that accepted or refused everything would fail.
  expect(refused).toBeGreaterThan(10);
  expect(checked - refused).toBeGreaterThan(10);
});
