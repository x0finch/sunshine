import { USE_GUIDE } from "@sunshine/strategy/use";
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
you call: none comes with another, so one that proposes orders names the tool that follows them as well.

state {name: {...}}: only the fields the platform has something to do with. Others need no entry
  label, unit            what the owner reads; a unit that is a coin is written "BTC"
  edit: "owner"          a parameter: only the owner changes it, with default and options, or min, max and step
  history: true          its course is kept for ctx.history and the page: whatever it holds, a number, a
                         text or a list, at most 8 KB of JSON each time it changes, every value for a
                         week; a number is also drawn, one an hour for longer
  overview: true         stands on the overview, at most three; a short text or a number
A strategy that trades has one number of a coin with history and overview: all it has now, in that
coin. It is the first such field, and the platform adds up what a day changed by it. What it has is
what the owner gave it (a parameter), what it made, and what its positions are worth now less what they
cost. Leave it as it is while a price is missing.

actions {name: {...}}: what the engine sends the reducer
  cron: "7 9 * * *"      when it comes, again and again: minute hour day month weekday, in UTC, at most
                         once a minute. null: not until your code sets it. One that was missed while the
                         engine was away comes once, late. It does not come when the version goes live:
                         start does, so do there what cannot wait for the first time. A day and a weekday
                         both given mean either: "0 0 13 * 5" is every Friday and every 13th. @daily,
                         @hourly, L, W and # are taken as croner reads them
  title                  what the owner reads for it where its times stand
  refresh: true          刷新 sends it too, at once and besides its times
  label                  a button. The owner confirms it with a passkey. danger: true paints it red; input holds
                         what it takes, {name: {label, unit, default, and options or min, max, step}}
  from: "agent"          you send it with tellStrategy; it has from (your name) and message
Three come without an entry: start, first of all whenever your code starts, after a restart of the
engine too; orderEnded {order}, with a tool that proposes orders; and set {changed}, after the owner changed parameters.
Your code sets its own times with ctx.cron(action, when), for an action whose manifest gives it a cron:
a cron again and again, a Date once and a minute ahead at the soonest (a retry in five minutes), null
no more. What it set is stored with the rest of the call and stays across restarts; a new version and
one put on again start from the manifest. So count on no timed action to come only as often as it says.

### strategy.ts: a reducer

It exports
  reducer(state, action, ctx)  the one async function the engine calls, one action at a time
  initial                      the state at first, without the owner's fields
  migrate(old)                 optional: makes the new state of the old one's when a version replaces another.
                               Without it the state goes on as it is, and fields it lacks come from initial
Unlike Redux's it changes the state it is given, reads and proposes. What one call did, the state, the
orders and the messages, is stored whole when it returns, and none of it when it throws. An
start or an orderEnded that throws comes again until it is taken. State is JSON, 200 KB at most, and survives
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
A tool is ctx.capability.name(input); what each takes and gives stands with it under use above, and in
types.d.ts. Every tool gives a promise: await it, one step to a line. It throws when it did not work. Check what came before you use it. What is not in the manifest is
refused. An answer has 4 MB at most, and a strategy reads 300 times a minute at most.

A tool that proposes orders takes {kind, order, why, minutes}: kind is "open" or "close", and what an
order holds its capability says.
The platform works out no risk: the owner sees the contract, side, size and price, and your words as
yours, unchecked. So why says for every opening order what can be lost and from where on, in a sentence
such as 到期价低于 95,000 开始亏，跌得越多亏得越多. The owner signs every order by hand, so propose
rarely, in 400 characters at most, and leave time to answer.
Keep the orderId that it gives in the state, with the state you are in, and do not propose it again. On
start, when you still wait for that order, call the tool that follows it, of the same capability, with
{orderId}: the engine has forgotten that you do.
Until you did, the order can be neither signed nor looked up. If it ended meanwhile, orderEnded comes at once. Compare order.id with the one you wait for.
order.result is "filled" with size and price as the exchange filled it, "unfilled", "rejected" with its reason, or
"void" when it was never sent, with order.why: "rejected" by the owner, "expired" unsigned, or "withdrawn" by the platform.
All you know of the platform is the tools you named. While the owner has paused opening, an open is refused
and that call counts for nothing; one that wants to stop by itself keeps that in its own state.
When the owner takes you off while an order is on its way, you still hear start and orderEnded, but
nothing else, and can propose nothing; then you are ended.

ctx.notify(what, more): what is said right after the strategy's name as one line, so leave the name
out: at most 40 characters, "接管了现有仓位"; more has the details. Web addresses are taken out.

### page.html: what the strategy's page looks like

An ordinary web page: HTML, <style> and <script>, 256 KB at most, everything in the one file. It runs on
the owner's phone in a sandbox: no network, no storage, no navigation, no other window. ECharts is
there as echarts. It has three functions:
  sunshine.onState(fn)              fn gets the whole state, the owner's fields too, at first and whenever
                                    the state or the look changed: draw again
  sunshine.history(field, days)     a promise of [{at, value}] of a field with history: true: of a number
                                    one an hour; of anything else every value of the last week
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
The platform draws the title, the state and the orders itself, and a menu beside the title that holds
every button and every parameter: the page shows, and what the owner does is in that menu. So leave
those out, and put no button on the page. Never ask for a key or a password.

## Before you submit

Call check_package, fix everything it lists, compile, then submit_package with a note: one line that
says what changed and why. The owner reads it beside every draft. When only page.html changed the
owner is told so, and the strategy is not restarted.
What you submit is a draft, numbered per strategy. Drafts wait side by side: a newer one closes none,
and the owner approves the one he looks at. That one is a version from then on; the drafts before it
are deleted for good, read_version no longer finds them, and those after it wait on. Keep what you
may need again yourself.
A package may bring samples.json: up to 8 states you made up, as [{ "name": "有持仓", "state": {...} }],
each name at most 20 characters. The owner looks at page.html drawn from them before anything runs,
so give one for each way the page can look. The engine never reads them.
Your code is first loaded once the owner approved it: when that fails, or migrate does, the version
before stays and its logs say why. Read the logs after it goes live.
A version with ui.json and a class is of a form that no longer runs: write it anew as above. The new
one starts from initial, with no order of the old one open and no parameter of it kept.

## A whole example
${files}
`;
