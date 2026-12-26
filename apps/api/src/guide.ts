import { COLOURS, PARTS, SERIES } from "@sunshine/shared/chart";
import { COMPONENTS, HOLDS_CHILDREN, PLATFORM_COMMANDS } from "@sunshine/shared/package";
import { VENUES } from "@sunshine/venues/request";
import { z } from "zod";
import { example } from "./example.ts";

const files = Object.entries(example)
  .map(([name, text]) => `--- ${name}\n${text}`)
  .join("\n");

const components = Object.entries(COMPONENTS)
  .map(([name, shape]) => {
    const { properties = {}, required = [] } = z.toJSONSchema(shape);
    const props = Object.entries(properties).map(([prop, p]) => {
      const values = typeof p === "object" && p.enum ? ` (${p.enum.join(" | ")})` : "";
      return `${prop}${required.includes(prop) ? "" : "?"}${values}`;
    });
    return `  ${name} {${props.join(", ")}}: ${shape.description}`;
  })
  .join("\n");

export const GUIDE = `# Writing a package for Sunshine

You submit packages; the owner reviews each version, and nothing runs before that. You cannot
approve, sign, send a command or change a parameter. Words the owner reads (names, labels, notes,
reasons) are Chinese.

## A strategy: strategy.ts, manifest.json, ui.json

strategy.ts exports \`class Strategy\`. It is TypeScript that Bun runs as it is, in a process of its
own with no network and no files. It may import what is built into Bun and Node, and decimal.js,
which is there for amounts: a plain number cannot hold 0.1. \`import type { Context, EndedOrder } from
"sunshine"\` gives the types. Every method is optional but tick, and may be async:
  start(ctx)                 once, when the process starts
  tick(ctx)                  every manifest.every seconds
  command(ctx, name, value)  a command declared in the manifest was sent by the owner
  hear(ctx, sender, message) kind "agent" only: an agent said something with tell_strategy
  order(ctx, order)          an order you proposed ended: order.state is filled, unfilled, rejected or void

ctx offers, all of it without a promise to wait for:
  ctx.params, ctx.now        parameters as the owner set them; the time, a Date
  ctx.memory                 an object of JSON values, kept across restarts and versions
  ctx.state                  the strategy's own state; ctx.move("event") follows a declared transition
  ctx.opens, ctx.orders      false while the owner paused opening; your orders not ended yet, by id
  ctx.read(path, query)      OKX's own answer to a GET, parsed: any path under ${VENUES.okx.publicPaths.join(" or ")}
                             with the venue "public": any answer in JSON to an address in urls
  ctx.report({name: value})  what the page shows under /report/name
  ctx.metric(name, value)    a point of a metric that ui.json shows; the last of each hour is kept
  ctx.notify(what, more)     a Telegram message to the owner; use it sparingly; web addresses are taken out.
    what is said right after the strategy's name as one line, so leave the name out: at most 40
    characters, "接管了现有仓位"; more has the details, "卖出 50 张，均价 0.05 BTC", or is left out
  ctx.log(text)              a line you can read back with read_logs
  ctx.propose(kind, order, why, minutes)  asks for one order; returns its id, throws with why not
    kind is "open" or "close"; order is one option, perpetual swap, future or spot pair of OKX:
    {"instrument": "BTC-USD-270108-100000-C", "side": "buy", "size": "1", "price": "0.0048"}
    instrument is OKX's name of it (BTC-USDT-SWAP, BTC-USD-270326, BTC-USDT); size counts contracts,
    or for spot the coin; price is of one coin, in what OKX quotes it in. Nothing is rounded: what
    does not fit OKX's lot and tick is refused, with why. It fills at once at that price or better,
    or what is left of it is canceled. A close may not exceed the position OKX holds, or for spot
    the coin's available balance; spot opens by buying and closes by selling. Leverage is what the
    owner set at OKX. Two more fields, when you need them: "margin": "isolated" for contracts whose
    margin is kept apart (else "cross", all of the account's; close as you opened), and
    "fill": "all" to fill whole or not at all (else what can be filled is)
  ctx.withdraw(id)           takes back a proposal that is not signed yet
What a method did is stored whole when it returns, and none of it when it throws.

"keys" in the manifest says what the strategy itself does with the owner's keys:
  []                 reads public data only and proposes nothing
  ["read"]           reads the account too: ${VENUES.okx.privatePaths.join(", ")}
  ["trade"]          proposes orders, and decides on public data only
  ["read", "trade"]  both

"venue" in the manifest says where ctx.read goes, one for each strategy:
  "okx"     paths of OKX, and orders
  "public"  no exchange, no keys and no orders: only the addresses in "urls", each written whole, as
            "https://www.deribit.com/api/v2/public/ticker"; no patterns, and no query, which goes in
            the second argument of ctx.read. The owner sees them and approves them with the version
Declare no more than you use: the owner sees it, and what is not declared is refused. For any that
trades the owner also picks a read-only key, with which the platform looks orders up.

The platform writes the request to OKX, sends it and looks it up; it is built in, so no package
does that. It works out no risk: the owner sees the contract, side, size and price, and your words as
yours, unchecked. So \`why\` says for every opening order what can be lost and from where on, in a
sentence such as 到期价低于 95,000 开始亏，跌得越多亏得越多.
The owner signs every order by hand, so propose rarely, say why in a few sentences (400 characters at
most), and leave time to answer. After a restart you get memory, state and params back: do not propose again what you
already proposed.

Kinds: "code" decides by itself, "monitor" only watches, "agent" is driven by you. For the last,
wake up on your own schedule, read what you need, think, and call tell_strategy; hear() checks
what you said against the parameters the owner set and proposes. Your words never reach the
exchange by themselves.

States: declare every state the strategy can be in, and the transitions between them. A move that
is not declared is refused. \`carries\` says, for each state of the version before, the state this
version continues in. Without it the owner cannot switch while the strategy is in that state.

ui.json is a json-render page: {"root": id, "elements": {id: {"type", "props", "children"}}}.
A value may be {"$state": "/report/name"}, "/params/name", "/own" or "/opens"; \`visible\` takes a
condition on them: {"$state": "/report/name"} for a text that is not empty, a number but 0 or a true (a list always counts), with "eq", "neq", "gt",
"gte", "lt" or "lte" to compare and "not": true to turn it round; a list of them, or {"$and": [...]},
for all, {"$or": [...]} for any. Show nothing rather than a word for nothing. There is no code, and
no colour but by its name in a Chart. ${[...HOLDS_CHILDREN].join(", ")} take children, no other does. Components and their props:
${components}
Chart takes the option of an ECharts chart as data, so a chart the platform has no component for needs
nothing of the platform: ${PARTS.join(", ")}, with series of the types ${SERIES.join(", ")}. Write how it
looks in ui.json and let {"$state": "/report/..."} stand for the figures. A colour is a name, which
follows the look the reader chose: ${COLOURS.join(", ")}. Axes have no lines unless you ask for them.
A formatter is a template such as "{b}", never a function; give a point a \`name\` and "{b}" says it when
a finger is held on the chart. No HTML, pictures or links.
Funds is the one component the platform reads too: {"metric": "funds", "coin": "BTC"} says which
metric is all the strategy has now, and in which coin. A strategy that trades has exactly one, at
the top, and calls ctx.metric("funds", ...) at every tick; the overview, the lists and the charts
show that figure, and the platform works out what a day changed. What it has is what the owner gave
it (a parameter), what it made, and what its positions are worth now less what they cost. Say
nothing while a price is missing. Count, report and name amounts in that one coin, never in
dollars; when the coin changes, give the metric another name. Do not draw it a second time.
Commands every strategy has: ${Object.keys(PLATFORM_COMMANDS).join(", ")}.

## Before you submit

Call check_package, fix everything it lists, then submit_package with a note saying what changed
and why. Read the logs after it goes live.

## A whole example
${files}
`;
