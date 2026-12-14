import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import type { Sealed } from "./codec.ts";
import type { ItemBody, ReceiptBody } from "./types.ts";

// In the repository the contracts sit beside apps/; an image that bundles this module (the
// console's) copies them and names their directory in CONTRACTS_DIR.
const SCHEMAS = process.env.CONTRACTS_DIR
  ? pathToFileURL(`${process.env.CONTRACTS_DIR.replace(/\/$/, "")}/schemas/`)
  : new URL(["..", "..", "..", "contracts", "schemas", ""].join("/"), import.meta.url);

function load(): Ajv2020 {
  // strictRequired would reject the "no item on a chain head" rule, a `required` under `not`.
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
  for (const name of readdirSync(SCHEMAS)) {
    ajv.addSchema(JSON.parse(readFileSync(new URL(name, SCHEMAS), "utf8")));
  }
  return ajv;
}

const ajv = load();

/** A schema by name, or a part of one by `name#/pointer` (as `panel#/$defs/reply`). */
export function validator<T>(name: string): ValidateFunction<T> {
  const [file, pointer] = name.split("#");
  const url = `https://sunshine.local/contracts/${file}.schema.json`;
  const fn = ajv.getSchema<T>(pointer === undefined ? url : `${url}#${pointer}`);
  if (fn === undefined) throw new Error(`schema ${name} not found`);
  return fn;
}

/** An item; versions 1 and 2 are retired. */
export const isItem = validator<Sealed<ItemBody>>("item.v3");
export const isReceipt = validator<Sealed<ReceiptBody>>("receipt");

export function errors(fn: ValidateFunction): string {
  return ajv.errorsText(fn.errors);
}
