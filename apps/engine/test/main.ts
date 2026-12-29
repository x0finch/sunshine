// The engine as main.ts starts it, in a world of stand-ins: every address a capability has of its own is
// answered at STAND_IN. Nothing of this is in the engine itself, so one that trades cannot be pointed
// anywhere but at the exchange.
import { CAPABILITIES } from "@sunshine/capabilities/tools";
import { Engine } from "../src/app.ts";
import { fromEnv } from "../src/config.ts";
import type { Http } from "../src/capabilities/door.ts";
import { serve } from "../src/serve.ts";

const standIn = process.env.STAND_IN;
if (!standIn) throw new Error("STAND_IN is not set");
const own = Object.values(CAPABILITIES).flatMap(({ origins }) =>
  origins === "public" ? [] : origins,
);
const http: Http = (url, init) => {
  const { origin } = new URL(url);
  return fetch(own.includes(origin) ? standIn + url.slice(origin.length) : url, init);
};

await serve(new Engine(fromEnv(), http));
