import { USE_GUIDE } from "@sunshine/shared/use";
import { example, types } from "./example.ts";

const files = Object.entries(example)
  .map(([name, text]) => `--- ${name}\n${text}`)
  .join("\n");

export const GUIDE = `# Writing a package for Sunshine

You submit packages; the owner reviews each version, and nothing runs before that. You cannot
approve, sign, press a button or change a parameter. Words the owner reads (names, labels, notes,
reasons, the page) are Chinese.

The platform gives permissions, sends actions and stores the state. All else is the strategy's.

## Three files: strategy.ts, manifest.json, page.html

### manifest.json: what it may do, and what the engine does for it

${USE_GUIDE}
why is for the owner, who sees it beside the permission. Declare no more than you use, and every tool
you call: none comes with another, so one that proposes orders names okx.followOrder as well.

state {name: {...}}: only the fields the platform has something to do with. Others need no entry
  label, unit            what the owner reads; a unit that is a coin is written "BTC"
  edit: "owner"          a parameter: only the owner changes it, with default and options, or min, max and step
  history: true          a number whose course is kept, for a chart and for ctx.history
  overview: true         stands on the overview, at most three; a short text or a number
A strategy that trades has one number of a coin with history and overview: all it has now, in that
coin. It is the first such field, and the platform adds up what a day changed by it. What it has is
what the owner gave it (a parameter), what it made, and what its positions are worth now less what they
cost. Leave it as it is while a price is missing.

actions {name: {...}}: what the engine sends the reducer
  every: "1m"            again and again (30s, 1m, 6h), at once when the version goes live
  at: "09:00"            once a day, UTC; one that was missed comes late, once
  label                  a button. The owner confirms it with a passkey. danger: true paints it red; input holds
                         what it takes, {name: {label, unit, default, and options or min, max, step}}
  from: "agent"          you send it with tell_strategy; it has from (your name) and message
Three come without an entry: start, first of all whenever your code starts, after a restart of the
engine too; order_ended {order}, with okx.proposeOrder; and set {changed}, after the owner changed parameters.

### strategy.ts: a reducer

It exports
  reducer(state, action, ctx)  the one async function the engine calls, one action at a time
  initial                      the state at first, without the owner's fields
  migrate(old)                 optional: makes the new state of the old one's when a version replaces another.
                               Without it the state goes on as it is, and fields it lacks come from initial
Unlike Redux's it changes the state it is given, reads and proposes. What one call did, the state, the
orders and the messages, is stored whole when it returns, and none of it when it throws. An
start or an order_ended that throws comes again until it is taken. State is JSON, 200 KB at most, and survives
restarts. Whoever may open the strategy's page can read all of it.

How you write it is yours. A few ifs do for one that only watches. One that trades does better as a
state machine, with a table of what each state does with each action: it waits for signatures and
fills, and is restarted in between. Ignore an action that means nothing now; when a button has nothing
to do, say so with ctx.notify.

It is TypeScript that Bun runs as it is, in a process of its own with no network and no files. It may
import what is built into Bun and Node, and decimal.js for amounts: a plain number cannot hold 0.1.
These are the types. check_package gives types.d.ts beside them, written from your manifest; compile
against both with "strict", and do not submit either.

${types}
ctx.okx.readMarket and readAccount({path, query}) give the data of OKX's answer; ctx.web.name() gives the
site's answer. Every tool gives a promise: await it, one step to a line. It throws when it did not work. Check what came before you use it. What is not in the manifest is
refused. An answer has 4 MB at most, and a strategy reads 300 times a minute at most.

ctx.okx.proposeOrder({kind, order, why, minutes}) asks for one order, kind "open" or "close", of one option,
perpetual swap, future or spot pair:
  {"instrument": "BTC-USD-270108-100000-C", "side": "buy", "size": "1", "price": "0.0048"}
instrument is OKX's name of it (BTC-USDT-SWAP, BTC-USD-270326, BTC-USDT); size counts contracts, or for
spot the coin; price is of one coin, in what OKX quotes it in. Nothing is rounded: what does not fit
OKX's lot and tick is refused, with why. It fills at once at that price or better, or what is left of
it is canceled. A close may not exceed the position OKX holds, or for spot the coin's available
balance; spot opens by buying and closes by selling. Leverage is what the owner set at OKX. margin:
"isolated" is for contracts whose margin is kept apart (else "cross"; close as you opened), and
fill: "all" fills whole or not at all.
The platform works out no risk: the owner sees the contract, side, size and price, and your words as
yours, unchecked. So why says for every opening order what can be lost and from where on, in a sentence
such as 到期价低于 95,000 开始亏，跌得越多亏得越多. The owner signs every order by hand, so propose
rarely, in 400 characters at most, and leave time to answer.
Keep the orderId that it gives in the state, with the state you are in, and do not propose it again. On
start, when you still wait for that order, call ctx.okx.followOrder({orderId}): the engine has forgotten that you do.
Until you did, the order can be neither signed nor looked up. If it ended meanwhile, order_ended comes at once. Compare order.id with the one you wait for.
order.result is "filled" with size and price as OKX filled it, "unfilled", "rejected" with OKX's reason, or
"void" when it was never sent: not signed in time, turned down by the owner, or taken back by the platform.
All you know of the platform is the tools you named. While the owner has paused opening, an open is refused
and that call counts for nothing; one that wants to stop by itself keeps that in its own state.
When the owner takes you off while an order is on its way, you still hear start and order_ended, but
nothing else, and can propose nothing; then you are ended.

ctx.notify(what, more): what is said right after the strategy's name as one line, so leave the name
out: at most 40 characters, "接管了现有仓位"; more has the details. Web addresses are taken out.

### page.html: what the strategy's page looks like

An ordinary web page: HTML, <style> and <script>, 256 KB at most, everything in the one file. It runs on
the owner's phone in a sandbox: no network, no storage, no navigation, no other window. ECharts is
there as echarts. It has three functions:
  sunshine.onState(fn)              fn gets the whole state, the owner's fields too, at first and whenever
                                    the state or the look changed: draw again
  sunshine.history(field, days)     a promise of [{at, value}], one an hour, of a field with history: true
  sunshine.dispatch(name, input)    asks to press a button, or with "set" and {field: value} to change
                                    parameters. The platform shows its own question and the owner decides
What can be worked out on the phone, such as a line that is dragged, work out there.

It follows the theme. Plain elements look right as they are: h2, p, dl with div, dt and dd for figures, table, ul,
label, button (class danger, or quiet), select, input of type range, number and text; class quiet for a
remark, actions for a row of buttons. For the rest use the variables, never a colour of your own:
  --background --foreground --title --card --muted-foreground --dim --faint --border --primary
  --info --coin-2 --coin-3 --gain --loss --warning --radius
In a canvas read them with getComputedStyle(document.documentElement). The page is as wide as the
phone and as high as it needs to be. Handlers go in a script: an attribute such as onclick never runs.
The platform draws the title, the state, a menu with every button, the orders and the parameters itself,
so leave those out. Never ask for a key or a password.

## Before you submit

Call check_package, fix everything it lists, compile, then submit_package with a note saying what
changed and why. When only page.html changed the owner is told so, and the strategy is not restarted.
Your code is first loaded once the owner approved it: when that fails, or migrate does, the version
before stays and its logs say why. Read the logs after it goes live.
A version with ui.json and a class is of a form that no longer runs: write it anew as above. The new
one starts from initial, with no order of the old one open and no parameter of it kept.

## A whole example
${files}
`;
