// What an agent can do over MCP. Every tool is one of the console service's agent calls: it
// reads the agent's own things, stores a proposal, or writes an order request for the
// strategy's host to take up. Nothing here approves, enables, disables, enters a key or presses
// a strategy's command, and no such tool may be added: those need a human's passkey, which the
// supervisor and the signing machine verify themselves.
import * as z from "zod";
import type { Scope } from "../agents.ts";
import type { ConsoleService } from "../service.ts";

/** One tool's work for the agent the console authenticated; refusals are `Refusal`s. */
export type AgentCall = (service: ConsoleService, agent: string) => Promise<unknown>;

export interface ToolSpec {
  name: string;
  scope: Scope;
  title: string;
  description: string;
  input: z.ZodObject;
  call: (args: never) => AgentCall;
}

const strategy = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/)
  .describe("The strategy's id, as in its manifest.");
const hash = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .describe("Lower-case hex SHA-256 of the record's RFC 8785 (JCS) encoding.");
const requestId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/)
  .describe("The request_id you chose for the order request.");
// The console checks these records against the shared contract and says what is wrong; this
// schema only passes them on.
const record = (what: string) => z.record(z.string(), z.unknown()).describe(what);

function tool<S extends z.ZodObject>(
  spec: Omit<ToolSpec, "input" | "call"> & { input: S; call: (args: z.infer<S>) => AgentCall },
): ToolSpec {
  return spec as unknown as ToolSpec;
}

const HOSTED_CODE =
  "A hosted strategy is a NautilusTrader 2.0.0rc9 Strategy (code.entry names the class; its config class is the same name with Config appended). Its code can import only NautilusTrader, the Python standard library, the service's installed libraries and the platform interface `sunshine` (recall and remember for its own storage, notify for a message to the human, account and items to read its subaccount and its orders); nothing else of the service exists where it runs, so every other module it needs is a file of its bundle. Its only network is HTTPS (port 443) to OKX and to the hosts its manifest declares in code.hosts, through the proxy named in HTTPS_PROXY; the human approving the version sees those hosts, and every other host is refused.";

const HUMAN =
  "Nothing you send here takes effect by itself: a human reads it in the console and approves it with a passkey, and you cannot approve, enable or disable anything, enter a key or press a strategy's command.";

export const TOOLS: ToolSpec[] = [
  tool({
    name: "list_strategies",
    scope: "read",
    title: "List my strategies",
    description:
      "The strategies this agent identity owns: id, the hash of the manifest a human approved (approvedManifest, null until one is), whether it is enabled and running, env (demo or live), subaccountUid (the subaccount its two keys belong to) and keys (the ids of its trade and read-only key), all three chosen by the human who enabled it, its state, and asked. A strategy registered with a retired manifest format is listed with legacy: true and does not run; submit a manifest in the current format to use it again. state is what the supervisor stored of what runs (contracts/strategy_lifecycle.json): state.state is one of draft (nothing approved yet), starting (its processes start on the approved version; waiting for the first heartbeat), running (its first heartbeat arrived), restarting (a process exited, its read-only key was refused or its heartbeat stopped; state.restartAt says when it starts again), stopping, or off (approved once; nothing runs); state.since is when it entered that state. asked is true while a version you asked for waits for a human's approval; a version the human rejected is asked for no longer, and get_strategy shows the rejection on that version. How the human's approval of an enable went (held by the signing machine until its hold ends, applied, undone, or refused with a reason) is in get_strategy's registration. Other agents' strategies are never listed.",
    input: z.object({}),
    call: () => (s, agent) => s.agentStrategies(agent),
  }),
  tool({
    name: "get_strategy",
    scope: "read",
    title: "Read one strategy",
    description:
      "One of your strategies with every manifest version you submitted (hash, hosted, when, which one is approved, and rejected: null, or {at, reason} once the human refused that version on the console, reason null when they gave none; a rejected version can never be approved or asked for again, so submit a new version). A strategy starts only after a human enabled it with a passkey, choosing demo or live and its two keys; you never see a key. The other fields and state are as list_strategies gives them.",
    input: z.object({ strategy }),
    call: (a) => (s, agent) => s.agentStrategy(agent, a.strategy),
  }),
  tool({
    name: "get_manifest",
    scope: "read",
    title: "Read a manifest version",
    description: "A manifest you submitted, by its hash, with when it was submitted.",
    input: z.object({ hash }),
    call: (a) => (s, agent) => s.agentManifest(agent, a.hash),
  }),
  tool({
    name: "get_code_bundle",
    scope: "read",
    title: "Read a code bundle",
    description: "A code bundle you submitted, by its hash.",
    input: z.object({ hash }),
    call: (a) => (s, agent) => s.agentContent(agent, "code_bundle", a.hash),
  }),
  tool({
    name: "list_order_requests",
    scope: "read",
    title: "List recent order requests",
    description:
      "The most recent order requests of one of your strategies (up to 100, newest first), each with its request_id, its status and its events: those that became an order (rejected_by_human when the human refused it), and those refused, expired or still waiting for the strategy's host. Statuses are as get_order_request describes them.",
    input: z.object({ strategy }),
    call: (a) => (s, agent) => s.agentOrders(agent, a.strategy),
  }),
  tool({
    name: "get_order_request",
    scope: "read",
    title: "Read an order request's outcome",
    description:
      "What became of an order request, read by its request_id: order_id (null until it is an order), the action, status (the latest event's) and the events so far. requested: it waits for the strategy's host. refused (with the reason in detail: an instrument that is not listed, a request id used before) or expired (the host did not take it up within 15 seconds): it never becomes an order. submitted (canceled for a cancel request): it is an order waiting for the human's passkey approval and then a 10-second hold. Every later event is one of the signing machine's receipts: accepted, sent, working, filled, canceled, expired, rejected, or voided when the human undid the approval; or rejected_by_human, when the human refused the order on the console instead of approving it, with their reason in detail if they gave one. An order the human refused is never placed: its status stays rejected_by_human, also after the signing machine's expired receipt that follows when the order's time runs out. Not found means you never sent that request_id. Poll this; nothing is pushed to you.",
    input: z.object({ strategy, request_id: requestId }),
    call: (a) => (s, agent) => s.agentOrder(agent, a.strategy, a.request_id),
  }),
  tool({
    name: "get_report",
    scope: "read",
    title: "Read what a strategy or source reported",
    description:
      "What one of your strategies or data sources last reported of itself (report, in the shape of contracts/schemas/report.schema.json, with made_at; null before its first report) and history: the reports kept of it over the last days (1 to 90, 7 when left out), oldest first, each with made_at. A long history is thinned to at most 120 reports, the latest of each equal stretch of the time. Reports are kept for 90 days. Use it to see which metric names a dashboard card can draw.",
    input: z.object({
      strategy,
      days: z.number().int().min(1).max(90).optional().describe("How many days back to read."),
    }),
    call: (a) => (s, agent) => s.agentReport(agent, a.strategy, a.days),
  }),
  tool({
    name: "submit_code_bundle",
    scope: "propose",
    title: "Submit a code bundle",
    description: `Store the code of a hosted strategy and get its hash. Submit it before the manifest that names it in code.hash. Stored code is append-only and addressed by hash: a change is a new bundle with a new hash. It runs nowhere until a human has read that exact version and approved a manifest naming its hash with a passkey. ${HOSTED_CODE} ${HUMAN}`,
    input: z.object({
      bundle: record(
        'A code bundle: {"version": 1, "type": "code_bundle", "files": {"<relative path>": "<UTF-8 text>", ...}}. At most 64 files and 1 MiB of text in all.',
      ),
    }),
    call: (a) => (s, agent) => s.submitBundle(agent, { bundle: a.bundle }),
  }),
  tool({
    name: "submit_manifest",
    scope: "propose",
    title: "Submit a manifest version",
    description: `Store a manifest version and get its hash. The first manifest with a new id creates the strategy, owned by this identity; a changed manifest is a new version with a new hash, and the running strategy keeps the approved one until a human approves the new one. Where it trades (demo or live) and its two keys are chosen by the human who enables it; neither is in the manifest. The platform sets no risk limits: a strategy declares its own commands (the platform interface's sunshine.commands), and every order waits for the human's passkey. Storing a manifest starts nothing; call request_enable to ask the human to look at it. A data source's manifest is taken here too: hosted code that only reads and reports (it defines report() and places no order), run on the schedule in run, with a read-only key only when read_key is true; an id stays a strategy or a data source for good. ${HUMAN}`,
    input: z.object({
      manifest: record(
        'A strategy manifest: {"version": 2, "type": "strategy_manifest", "id", "title", "description"}, and for a hosted strategy also "code": {"hash" (of a code bundle you submitted), "entry" ("module:Class"), and optionally "hosts"}. code.hosts lists the hosts the code reaches besides OKX: at most 8 lower-case DNS names (no scheme, port, path, wildcard or IP address), reached on port 443 only; leave it out when the code reaches OKX only. Settings a hosted strategy reads go in its code bundle. Or a data source manifest: {"version": 1, "type": "source_manifest", "id", "title", "description", "code" (as for a hosted strategy), "run", and optionally "read_key"}. run says when its report is read again: {"every_secs": 60 to 86400} on a schedule, {"max_age_secs": 10 to 86400} when a human opens the dashboard and the last report is older than that, or both; at least one. read_key: true asks for one read-only OKX key, which the human chooses when enabling it; left out, the source holds no key.',
      ),
    }),
    call: (a) => (s, agent) => s.submitManifest(agent, { manifest: a.manifest }),
  }),
  tool({
    name: "submit_card",
    scope: "propose",
    title: "Propose a dashboard card",
    description:
      "Propose a card for the console's dashboard, drawn from what one of your own strategies or data sources reports. It is stored as proposed and draws nothing: a human decides on the console whether the card is shown, and can remove it at any time. A card runs no code and reads nothing but its source's reports. Sending an id of yours again replaces that proposal, unless the human is showing it: then only they can remove it. You may keep a bounded number of cards.",
    input: z.object({
      card: record(
        'A dashboard card: {"version": 1, "type": "dashboard_card", "id" (the card\'s own name, like a strategy id), "title" (Chinese, at most 40 characters), "source" (the id of your strategy or data source), "view"}. view is one of {"kind": "figures", "metrics": [1 to 8 names]} (latest values), {"kind": "line", "metric", "days"} (one metric over 1 to 90 days), {"kind": "sparkline", "metric", "days"} (a small line beside the latest value), {"kind": "donut", "metrics": [2 to 8 names]} (latest values as shares of their sum), {"kind": "positions"} or {"kind": "details"}. A metric is named as the report names it: a figure\'s name in the report\'s metrics, or else in its pnl; a name the report lacks is shown as missing.',
      ),
    }),
    call: (a) => (s, agent) => s.submitCard(agent, { card: a.card }),
  }),
  tool({
    name: "request_enable",
    scope: "propose",
    title: "Ask a human to enable a manifest",
    description:
      "Ask the human to review one of your stored manifest versions. This only adds an entry to the list the human sees in the console; it enables nothing. The human reads the manifest (and for hosted the code at that hash) and enables it with a passkey, choosing demo or live and its two keys; only then does the strategy start. Watch get_strategy to see when a version is approved, or whether the human rejected it (rejected on the version, with their reason). A version the human rejected cannot be asked for again: submit a new one. Only a strategy's newest submitted version can be enabled: submitting a newer one closes every older version still waiting, and the human is told the older one needs nothing.",
    input: z.object({
      strategy,
      manifest: hash.describe("The hash of the stored manifest version."),
    }),
    call: (a) => (s, agent) => s.requestEnable(agent, a),
  }),
  tool({
    name: "submit_order_request",
    scope: "trade",
    title: "Submit an order request",
    description:
      "Send an order request for one of your remote strategies whose manifest a human has approved and enabled. It is stored, and the strategy's host takes it up and turns it into an order; the answer waits a few seconds for that. No limit judges it: the human approving it does. submitted, with an order_id: it is now an order (canceled, for a cancel request the service took). The order still waits for the human's passkey approval and a 10-second hold in which the human can undo it, so it can take minutes or never happen; follow it with get_order_request. refused, with the reason in detail: it never becomes an order. requested: the host has not decided yet; read the outcome with get_order_request. A request the host does not take up within 15 seconds expires and is never placed. A request_id is decided once, and its outcome is stored, a refusal included: sending the same request_id again, or reading it with get_order_request, returns that stored outcome (the refusal and its reason) and is never judged again, and with another body it is refused. So a new attempt, also after a refusal, an expiry or a rejection, needs a new request_id. A few of your requests may wait for their host at once. Order requests have their own, tighter rate limit.",
    input: z.object({
      request: record(
        'An order request: {"version": 2, "type": "order_request", "strategy": "<id>", "request_id": "<8 to 64 of A-Z a-z 0-9 _ ->", "action": {"kind": "open", "order": {"instrument", "side": "buy" | "sell", "size", "price"}} | {"kind": "reprice", "parent": "<request_id of the open or close>", "price"} | {"kind": "close", "order"} | {"kind": "cancel", "parent"}}. A close reduces a position the venue holds and may not exceed it. Sizes and prices are decimal strings.',
      ),
    }),
    call: (a) => (s, agent) => s.submitOrderRequest(agent, { request: a.request }),
  }),
];

export const INSTRUCTIONS =
  "Sunshine runs trading strategies behind a human's approval. With this server you propose and observe; you never approve. " +
  "Hosted strategy: submit_code_bundle, then submit_manifest naming it, then request_enable. " +
  "Hosted code imports nothing of the service but the platform interface `sunshine`; it carries all of its own logic in its bundle. " +
  "A hosted strategy may declare commands in Telegram's shape (a command and a description, with inline buttons of text and callback data) through `sunshine.commands`; a human presses a button on the console with a passkey, and the strategy's `on_command` gets the callback data and answers with a text or new buttons. Pause opens, resume and close now are default commands every strategy inherits and may override. " +
  "A hosted strategy reports itself with `report()`, returning a report in the shape of contracts/schemas/report.schema.json (version 1: summary, state, next_at, positions, pnl, metrics, details; each value with its kind and unit, times in UTC, a time in a detail written {at: <UTC>}); the platform asks for it after the strategy starts, after each command it answers and when a human presses 刷新, refuses one over the schema's caps and keeps the last good one. The console shows only this report of what the strategy holds and earns. Every text in a report is written in Chinese; parameters do not go in it, the command menu shows them. " +
  "Data source: the same three steps with a source manifest; it only reports, and its report is what the dashboard shows. submit_card proposes a dashboard card over your own strategy's or source's report, and a human decides whether it is shown; get_report reads the report and its history. " +
  "Remote strategy: submit_manifest (no code), then request_enable; once a human has enabled it, send orders with submit_order_request and read outcomes with get_order_request. " +
  "A human approves each manifest version and each order with a passkey; until then nothing runs and nothing trades. " +
  "You see only what this identity owns, and never a key.";
