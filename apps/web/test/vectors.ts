import { readFileSync } from "node:fs";

const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/vectors/${name}`, import.meta.url), "utf8"));

export const shortCodes: { id: string; short_code: string }[] = read("short_code.json").cases;

export const items: { name: string; body: Record<string, unknown>; id: string }[] = read(
  "vectors.json",
).cases.filter((c: { schema: string }) => c.schema === "item.v2");

export const codeOf = (id: string) => {
  const c = shortCodes.find((v) => v.id === id);
  if (!c) throw new Error(`no short-code vector for ${id}`);
  return c.short_code;
};

export const intakeFingerprints: { spki: string; words: string }[] =
  read("intake_fingerprint.json").cases;
