import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import type { Sealed } from "./codec.ts";
import type { ItemBody, ReceiptBody } from "./types.ts";

const SCHEMAS = new URL("../../../contracts/schemas/", import.meta.url);

function load(): Ajv2020 {
  // strictRequired would reject the "no item on a chain head" rule, a `required` under `not`.
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
  for (const name of readdirSync(SCHEMAS)) {
    ajv.addSchema(JSON.parse(readFileSync(new URL(name, SCHEMAS), "utf8")));
  }
  return ajv;
}

const ajv = load();

export function validator<T>(name: string): ValidateFunction<T> {
  const fn = ajv.getSchema<T>(`https://sunshine.local/contracts/${name}.schema.json`);
  if (fn === undefined) throw new Error(`schema ${name} not found`);
  return fn;
}

const isItemV1 = validator<Sealed<ItemBody>>("item");
export const isItemV2 = validator<Sealed<ItemBody>>("item.v2");

/** Either version of an item. */
export function isItem(raw: unknown): raw is Sealed<ItemBody> {
  return itemSchema(raw)(raw);
}

/** The schema an item is checked against, by the version it claims; for its errors. */
export function itemSchema(raw: unknown): ValidateFunction<Sealed<ItemBody>> {
  const v2 = (raw as { body?: { version?: unknown } } | null)?.body?.version === 2;
  return v2 ? isItemV2 : isItemV1;
}
export const isReceipt = validator<Sealed<ReceiptBody>>("receipt");

export function errors(fn: ValidateFunction): string {
  return ajv.errorsText(fn.errors);
}
export const isKeyRequest = validator("key_request");
export const isRegistration = validator("registration");
