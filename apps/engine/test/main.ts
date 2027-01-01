// The engine as main.ts starts it, in a world of stand-ins: every address a capability has of its own is
// answered at STAND_IN. Nothing of this is in the engine itself, so one that trades cannot be pointed
// anywhere but at the exchange.
import { readFileSync } from "node:fs";
import { CAPABILITIES } from "@sunshine/capabilities/tools";
import { Engine } from "../src/app.ts";
import { Config, fromEnv, PACE } from "../src/config.ts";
import type { Http } from "../src/door.ts";
import { serve } from "../src/serve.ts";

const standIn = process.env.STAND_IN;
if (!standIn) throw new Error("STAND_IN is not set");
// A drill puts every clock of its system forward together, so that what takes half a minute is not
// waited for. It says how many milliseconds in this file, which is there before the engine starts.
const aheadFile = process.env.AHEAD_FILE;
if (!aheadFile) throw new Error("AHEAD_FILE is not set");
const now = (): Date => {
  const ahead = Number(readFileSync(aheadFile, "utf8"));
  if (!Number.isFinite(ahead)) throw new Error(`${aheadFile} holds no number`);
  return new Date(Date.now() + ahead);
};
const own = Object.values(CAPABILITIES).flatMap(({ origins }) =>
  origins === "public" ? [] : origins,
);
/** On a machine that reaches the internet only through a proxy, which is asked by name (a cloud
 * session's), what the door pinned to an address it checked is asked by the name it is for. */
const byName = (url: string, init?: Parameters<Http>[1]): string => {
  const name = (init?.tls as { serverName?: string } | undefined)?.serverName;
  if (!process.env.HTTPS_PROXY || !name) return url;
  const named = new URL(url);
  named.hostname = name;
  return named.toString();
};
const http: Http = (url, init) => {
  const { origin } = new URL(url);
  return fetch(own.includes(origin) ? standIn + url.slice(origin.length) : byName(url, init), init);
};

// A drill waits for every answer of the engine, so it asks the console as often here as in its own
// tests. What it does does not depend on that.
const pace = { ...PACE, sync: 0.1, linked: 0.1, poll: 0.5, figures: 0 };
const set = fromEnv();
// oxlint-disable-next-line typescript/no-misused-spread
const config = new Config({ ...set, owner: [...set.owner], pace });

await serve(new Engine(config, http, now));
