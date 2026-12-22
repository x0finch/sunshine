import { COMPONENTS, PLATFORM_COMMANDS } from "@sunshine/shared/package";
import { example } from "./example.ts";

const files = Object.entries(example)
  .map(([name, text]) => `--- ${name}\n${text}`)
  .join("\n");

export const GUIDE = `# Writing a package for Sunshine

You submit packages; the owner reviews each version, and nothing runs before that. You cannot
approve, sign, send a command or change a parameter. Words the owner reads (names, labels, notes,
reasons) are Chinese.

## A strategy: strategy.py, manifest.json, ui.json

strategy.py defines \`class Strategy\`. It runs in a process of its own with no network and no
files; it may import the standard library and nautilus_trader. Every method is optional but tick:
  start(ctx)                 once, when the process starts
  tick(ctx)                  every manifest.every seconds
  command(ctx, name, value)  a command declared in the manifest was sent by the owner
  hear(ctx, sender, message) kind "agent" only: an agent said something with tell_strategy
  order(ctx, order)          an order you proposed ended: order["state"] is filled, unfilled, rejected or void

ctx offers:
  ctx.params, ctx.now        parameters as the owner set them; the time (aware datetime, UTC)
  ctx.memory                 a dict of JSON values, kept across restarts and versions
  ctx.state                  the strategy's own state; ctx.move("event") follows a declared transition
  ctx.read(path, **query)    the venue's answer to a GET of a path its package allows, parsed
  ctx.report(name=value)     what the page shows under /report/name
  ctx.metric(name, value)    a point of a metric that ui.json shows; the last of each hour is kept
  ctx.notify(text)           a Telegram message to the owner; use it sparingly; web addresses are taken out
  ctx.log(text)              a line you can read back with read_logs
  ctx.propose(kind, order, why, minutes)  asks for one order; returns its id
    kind is "open" or "close"; order is what the venue package understands. For okx:
    {"instrument": "BTC-USD-270108-100000-C", "side": "buy", "size": "1", "price": "0.0048"}
    where the price is of one coin's worth, in that coin
  ctx.withdraw(id)           takes back a proposal that is not signed yet

A strategy whose manifest says "trades": false cannot propose. The platform works out the largest
loss of an order from the venue package; you do not state it. The owner signs every order by hand,
so propose rarely, say why in one or two sentences, and leave time to answer. After a restart you
get memory, state and params back: do not propose again what you already proposed.

Kinds: "code" decides by itself, "monitor" only watches, "agent" is driven by you. For the last,
wake up on your own schedule, read what you need, think, and call tell_strategy; hear() checks
what you said against the parameters the owner set and proposes. Your words never reach the
exchange by themselves.

States: declare every state the strategy can be in, and the transitions between them. A move that
is not declared is refused. \`carries\` says, for each state of the version before, the state this
version continues in. Without it the owner cannot switch while the strategy is in that state.

ui.json is a json-render page: {"root": id, "elements": {id: {"type", "props", "children"}}}.
A value may be {"$state": "/report/name"}, "/params/name", "/own" or "/opens"; \`visible\` takes a
condition on them. There are no colours and no code. Components and their props:
${Object.entries(COMPONENTS)
  .map(([name, shape]) => `  ${name}: ${Object.keys(shape.shape).join(", ") || "children only"}`)
  .join("\n")}
Funds is the one component the platform reads too: {"metric": "funds", "coin": "BTC"} says which
metric is all the strategy has now, and in which coin. A strategy that trades has exactly one, at
the top, and calls ctx.metric("funds", ...) at every tick; the overview, the lists and the charts
show that figure, and the platform works out what a day changed. What it has is what the owner gave
it (a parameter), what it made, and what its positions are worth now less what they cost. Say
nothing while a price is missing. Count, report and name amounts in that one coin, never in
dollars; when the coin changes, give the metric another name. Do not draw it a second time.
Metric's tone "sign" colours a gain or a loss. CandleChart data is [[time, open, high, low, close], ...],
oldest first. Heatmap data is [[xIndex, yIndex, value], ...]. Table rows are lists of cells.
Commands every strategy has: ${Object.keys(PLATFORM_COMMANDS).join(", ")}.

## A venue: venue.py, manifest.json

venue.py is functions without network or keys; the engine sends what they describe.
  describe(order, facts)       -> {"title", "legs": [{"side","name","size","price"}], "price"}
  needs(order)                 -> {name: {"path", "query"}} to read first, such as the instrument's
                                  definition and the account's mode; the answers are \`facts\`
  request(order, order_id, facts) -> {"method", "path", "body"}; order_id goes in as the client order id
  max_loss(order, facts)       -> {"amount": "0.001", "coin": "BTC"}, or None when it cannot be known:
                                  then no order
  lookup(order, order_id)      -> {"path", "query"} that finds the order again
  change(order)                -> the signed size it adds to the position
  position(order)              -> {"path", "query"} that reads what is held
  held(order, answer)          -> the size held, as a signed string
  read_identity(answer)        -> {"account", "main", "can": ["read", "trade", "withdraw"], "bound",
                                  "label"} of the key that read manifest.identity, {"refused": why} when the
                                  venue will never take it, or {"unknown": code} for any other answer
  read_send(answer)            -> {"result": "taken" | "refused" | "expired" | "unknown", "text"}
  read_lookup(answer)          -> {"result": "filled" | "canceled" | "live" | "absent" | "unknown", "fill", "text"}
An order whose legs cannot fill as one must be refused (raise ValueError), never split.

## Before you submit

Call check_package, fix everything it lists, then submit_package with a note saying what changed
and why. Read the logs after it goes live.

## A whole example
${files}
`;
