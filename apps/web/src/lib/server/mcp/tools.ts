// What an agent can do over MCP. Every tool is one of the console service's agent calls: it
// reads the agent's own things, stores a proposal, or writes an order request for the
// strategy's host to take up. Nothing here approves,
// enables, disables, enters a key or changes a limit, and no such tool may be added: those
// need a human's passkey, which the supervisor and the signing machine verify themselves.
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
// The console checks these records against the shared contract and says what is wrong; the
// console only passes them on.
const record = (what: string) => z.record(z.string(), z.unknown()).describe(what);

function tool<S extends z.ZodObject>(
  spec: Omit<ToolSpec, "input" | "call"> & { input: S; call: (args: z.infer<S>) => AgentCall },
): ToolSpec {
  return spec as unknown as ToolSpec;
}

const HUMAN =
  "Nothing you send here takes effect by itself: a human reads it in the console and approves it with a passkey, and you cannot approve, enable or disable anything, enter a key or change a limit.";

export const TOOLS: ToolSpec[] = [
  tool({
    name: "list_strategies",
    scope: "read",
    title: "List my strategies",
    description:
      "The strategies this agent identity owns: id, subaccount, the hash of the manifest a human approved (approvedManifest, null until one is), whether it is enabled and running, env (demo or live: where the human who enabled it chose it trades; you cannot choose it), and its state. state.state is one of draft (nothing approved or asked), enable_requested (you asked; a human has not approved), held (the signing machine holds the approved enable; the human may still undo it until state.hold_ends), waiting_for_keys (approved; state.slots names the slots still without a key, read slots first, then trade slots), running, new_version (a newer version waits for approval; the approved one keeps running), taken_off (also when the human undid the enable in its hold), or refused (the signing machine refused the enable; state.reason says why). A version the human rejected on the console is asked for no longer: the state reads as if you had never asked for it (draft, taken_off, or the approved version's state), and get_strategy shows the rejection on that version. The state comes from what the databases hold, the signing machine's receipts among them. Other agents' strategies are never listed.",
    input: z.object({}),
    call: () => (s, agent) => s.agentStrategies(agent),
  }),
  tool({
    name: "get_strategy",
    scope: "read",
    title: "Read one strategy",
    description:
      "One of your strategies with every manifest version you submitted (hash, mode, previous, when, which one is approved, and rejected: null, or {at, reason} once the human refused that version on the console, reason null when they gave none; a rejected version can never be approved or asked for again, so submit a new version) and its read key slots: readKeys maps each read slot of the approved manifest to true once a human has entered its key, false while it still waits; tradeKeys lists the trade slots the signing machine has applied a key for. A strategy starts only after a human approved its manifest and entered every key; you never see a key. state is as list_strategies gives it.",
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
    name: "get_settings",
    scope: "read",
    title: "Read a settings object",
    description: "The settings object of a hosted strategy you submitted, by its hash.",
    input: z.object({ hash }),
    call: (a) => (s, agent) => s.agentContent(agent, "settings", a.hash),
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
      "What became of an order request, read by its request_id: order_id (null until it is an order), the action, status (the latest event's) and the events so far. requested: it waits for the strategy's host. refused (with the gate's reason in detail) or expired (the host did not take it up within 15 seconds): it never becomes an order. submitted (canceled for a cancel request): it is an order waiting for the human's passkey approval and then a 10-second hold. Every later event is one of the signing machine's receipts: accepted, sent, working, filled, canceled, expired, rejected, or voided when the human undid the approval; or rejected_by_human, when the human refused the order on the console instead of approving it, with their reason in detail if they gave one. An order the human refused is never placed: its status stays rejected_by_human, also after the signing machine's expired receipt that follows when the order's time runs out. Not found means you never sent that request_id. Poll this; nothing is pushed to you.",
    input: z.object({ strategy, request_id: requestId }),
    call: (a) => (s, agent) => s.agentOrder(agent, a.strategy, a.request_id),
  }),
  tool({
    name: "submit_code_bundle",
    scope: "propose",
    title: "Submit a code bundle",
    description: `Store the code of a hosted strategy and get its hash. Submit it before the manifest that names it in code.hash. Stored code is append-only and addressed by hash: a change is a new bundle with a new hash. It runs nowhere until a human has read that exact version and approved a manifest naming its hash with a passkey. ${HUMAN}`,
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
    description: `Store a manifest version and get its hash. The first manifest with a new id creates the strategy, owned by this identity; a changed manifest is a new version with a new hash, and the running strategy keeps the approved one until a human approves the new one. The limits you write are a proposal: they bind only once approved, and the signing machine then enforces the tighter of them and its own rules. Storing a manifest starts nothing; call request_enable to ask the human to look at it. ${HUMAN}`,
    input: z.object({
      manifest: record(
        'A strategy manifest: version 1, type "strategy_manifest", id, title, description, mode ("hosted" or "remote"), subaccount (the name people read), subaccount_uid (the account id the venue reports for that subaccount, digits: OKX `uid`; every key entered for the strategy must be of this account, no two strategies share one, and a new version keeps it), risk {name, hash}, keys [{slot, venue: "okx", permission: "trade" | "read"}], limits {instruments, max_size, price_band, max_orders_per_day, max_open_contracts, max_notional}, hosts, previous (the hash of the manifest last approved for this strategy, or null); for hosted also code {hash, entry} and settings_hash.',
      ),
      settings: record(
        "Hosted only: the settings object that hashes to the manifest's settings_hash. Leave it out for a remote strategy, or when you already submitted these settings.",
      ).optional(),
    }),
    call: (a) => (s, agent) =>
      s.submitManifest(
        agent,
        a.settings === undefined
          ? { manifest: a.manifest }
          : { manifest: a.manifest, settings: a.settings },
      ),
  }),
  tool({
    name: "request_enable",
    scope: "propose",
    title: "Ask a human to enable a manifest",
    description:
      "Ask the human to review one of your stored manifest versions. This only adds an entry to the list the human sees in the console; it enables nothing. The human reads the manifest (and for hosted the code at that hash), approves it with a passkey, then enters the keys its slots name; only then does the strategy start. Watch get_strategy to see when a version is approved and its key slots are filled, or whether the human rejected it (rejected on the version, with their reason). A version the human rejected cannot be asked for again: submit a new one.",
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
      "Send an order request for one of your remote strategies whose manifest a human has approved and enabled. It is stored, and the strategy's host takes it up and has its risk gate judge it; the answer waits a few seconds for that. submitted, with an order_id: it passed the gate and is now an order (canceled, for a cancel request the service took). The order still waits for the human's passkey approval and a 10-second hold in which the human can undo it, and the signing machine checks it against the approved manifest's limits before it reaches the venue, so it can take minutes or never happen; follow it with get_order_request. refused, with the reason in detail: it never becomes an order. requested: the host has not decided yet; read the outcome with get_order_request. A request the host does not take up within 15 seconds expires and is never placed. A request_id is decided once, and its outcome is stored, a refusal included: sending the same request_id again, or reading it with get_order_request, returns that stored outcome (the refusal and its reason) and is never judged again, and with another body it is refused. So a new attempt, also after a refusal, an expiry or a rejection, needs a new request_id. A few of your requests may wait for their host at once. Order requests have their own, tighter rate limit.",
    input: z.object({
      request: record(
        'An order request: {"version": 1, "type": "order_request", "strategy": "<id>", "request_id": "<8 to 64 of A-Z a-z 0-9 _ ->", "slot": "<trade slot, optional when the manifest has one>", "action": {"kind": "open", "order": {"instrument", "side": "buy" | "sell", "size", "price"}} | {"kind": "reprice", "parent": "<request_id of the open>", "price"} | {"kind": "close", "parent", "order"} | {"kind": "cancel", "parent"}}. Sizes and prices are decimal strings.',
      ),
    }),
    call: (a) => (s, agent) => s.submitOrderRequest(agent, { request: a.request }),
  }),
];

export const INSTRUCTIONS =
  "Sunshine runs trading strategies behind a human's approval. With this server you propose and observe; you never approve. " +
  "Hosted strategy: submit_code_bundle, then submit_manifest (with settings), then request_enable. " +
  "Remote strategy: submit_manifest (no code), then request_enable; once a human has approved it and entered its keys, send orders with submit_order_request and read outcomes with get_order_request. " +
  "A human approves each manifest version and each order with a passkey; until then nothing runs and nothing trades. " +
  "You see only what this identity owns, and never a key.";
