// What an agent can do over MCP. Every tool is one of the engine's agent paths: it reads the
// agent's own things, stores a proposal, or queues an order request. Nothing here approves,
// enables, disables, enters a key or changes a limit, and no such tool may be added: those
// need a human's passkey, which the supervisor and the signing machine verify themselves.
import * as z from "zod";
import type { Scope } from "../agents.ts";

export interface EngineCall {
  method: "GET" | "POST";
  segments: string[];
  body?: unknown;
}

export interface ToolSpec {
  name: string;
  scope: Scope;
  title: string;
  description: string;
  input: z.ZodObject;
  call: (args: never) => EngineCall;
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
// The engine checks these records against the shared contract and says what is wrong; the
// console only passes them on.
const record = (what: string) => z.record(z.string(), z.unknown()).describe(what);

function tool<S extends z.ZodObject>(
  spec: Omit<ToolSpec, "input" | "call"> & { input: S; call: (args: z.infer<S>) => EngineCall },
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
      "The strategies this agent identity owns: id, subaccount, the hash of the manifest a human approved (approvedManifest, null until one is), and whether it is enabled and running. Other agents' strategies are never listed.",
    input: z.object({}),
    call: () => ({ method: "GET", segments: ["strategies"] }),
  }),
  tool({
    name: "get_strategy",
    scope: "read",
    title: "Read one strategy",
    description:
      "One of your strategies with every manifest version you submitted (hash, mode, previous, when, and which one is approved) and its read key slots: readKeys maps each read slot of the approved manifest to true once a human has entered its key, false while it still waits. A strategy starts only after a human approved its manifest and entered every key; you never see a key.",
    input: z.object({ strategy }),
    call: (a) => ({ method: "GET", segments: ["strategies", a.strategy] }),
  }),
  tool({
    name: "get_manifest",
    scope: "read",
    title: "Read a manifest version",
    description: "A manifest you submitted, by its hash, with when it was submitted.",
    input: z.object({ hash }),
    call: (a) => ({ method: "GET", segments: ["manifests", a.hash] }),
  }),
  tool({
    name: "get_code_bundle",
    scope: "read",
    title: "Read a code bundle",
    description: "A code bundle you submitted, by its hash.",
    input: z.object({ hash }),
    call: (a) => ({ method: "GET", segments: ["code-bundles", a.hash] }),
  }),
  tool({
    name: "get_settings",
    scope: "read",
    title: "Read a settings object",
    description: "The settings object of a hosted strategy you submitted, by its hash.",
    input: z.object({ hash }),
    call: (a) => ({ method: "GET", segments: ["settings", a.hash] }),
  }),
  tool({
    name: "list_order_requests",
    scope: "read",
    title: "List recent order requests",
    description:
      "The most recent order requests of one of your strategies (up to 100), each with its status and events.",
    input: z.object({ strategy }),
    call: (a) => ({ method: "GET", segments: ["order-requests", a.strategy] }),
  }),
  tool({
    name: "get_order_request",
    scope: "read",
    title: "Read an order request's outcome",
    description:
      "What became of one order request: status and the events so far. queued: not taken up yet. refused: the strategy's risk gate or the service refused it (see the event's detail). submitted: it is an item waiting for the human's passkey approval and then a 10-second hold; later events come from the signing machine (for example filled, canceled, expired, rejected, or voided when the human undid the approval). Poll this; nothing is pushed to you.",
    input: z.object({ strategy, request_id: requestId }),
    call: (a) => ({ method: "GET", segments: ["order-requests", a.strategy, a.request_id] }),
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
    call: (a) => ({ method: "POST", segments: ["code-bundles"], body: { bundle: a.bundle } }),
  }),
  tool({
    name: "submit_manifest",
    scope: "propose",
    title: "Submit a manifest version",
    description: `Store a manifest version and get its hash. The first manifest with a new id creates the strategy, owned by this identity; a changed manifest is a new version with a new hash, and the running strategy keeps the approved one until a human approves the new one. The limits you write are a proposal: they bind only once approved, and the signing machine then enforces the tighter of them and its own rules. Storing a manifest starts nothing; call request_enable to ask the human to look at it. ${HUMAN}`,
    input: z.object({
      manifest: record(
        'A strategy manifest: version 1, type "strategy_manifest", id, title, description, mode ("hosted" or "remote"), subaccount, risk {name, hash}, keys [{slot, venue: "okx", permission: "trade" | "read"}], limits {instruments, max_size, price_band, max_orders_per_day, max_open_contracts, max_notional}, hosts, previous (the hash of the manifest last approved for this strategy, or null); for hosted also code {hash, entry} and settings_hash.',
      ),
      settings: record(
        "Hosted only: the settings object that hashes to the manifest's settings_hash. Leave it out for a remote strategy, or when you already submitted these settings.",
      ).optional(),
    }),
    call: (a) => ({
      method: "POST",
      segments: ["manifests"],
      body:
        a.settings === undefined
          ? { manifest: a.manifest }
          : { manifest: a.manifest, settings: a.settings },
    }),
  }),
  tool({
    name: "request_enable",
    scope: "propose",
    title: "Ask a human to enable a manifest",
    description:
      "Ask the human to review one of your stored manifest versions. This only adds an entry to the list the human sees in the console; it enables nothing. The human reads the manifest (and for hosted the code at that hash), approves it with a passkey, then enters the keys its slots name; only then does the strategy start. Watch get_strategy to see when a version is approved and its key slots are filled.",
    input: z.object({
      strategy,
      manifest: hash.describe("The hash of the stored manifest version."),
    }),
    call: (a) => ({ method: "POST", segments: ["enable-requests"], body: a }),
  }),
  tool({
    name: "submit_order_request",
    scope: "trade",
    title: "Submit an order request",
    description:
      "Queue an order request for one of your remote strategies whose manifest a human has approved and enabled. It is not an order yet: the service passes it through the strategy's risk gate, then every order waits for the human's passkey approval and a 10-second hold in which the human can undo it, and the signing machine checks it against the approved manifest's limits before it reaches the venue. So an order can take minutes or never happen; read the outcome with get_order_request. Sending the same request_id again returns the first request's outcome and places nothing twice. Order requests have their own, tighter rate limit.",
    input: z.object({
      request: record(
        'An order request: {"version": 1, "type": "order_request", "strategy": "<id>", "request_id": "<8 to 64 of A-Z a-z 0-9 _ ->", "slot": "<trade slot, optional when the manifest has one>", "action": {"kind": "open", "order": {"instrument", "side": "buy" | "sell", "size", "price"}} | {"kind": "reprice", "parent": "<request_id of the open>", "price"} | {"kind": "close", "parent", "order"} | {"kind": "cancel", "parent"}}. Sizes and prices are decimal strings.',
      ),
    }),
    call: (a) => ({ method: "POST", segments: ["order-requests"], body: { request: a.request } }),
  }),
];

export const INSTRUCTIONS =
  "Sunshine runs trading strategies behind a human's approval. With this server you propose and observe; you never approve. " +
  "Hosted strategy: submit_code_bundle, then submit_manifest (with settings), then request_enable. " +
  "Remote strategy: submit_manifest (no code), then request_enable; once a human has approved it and entered its keys, send orders with submit_order_request and read outcomes with get_order_request. " +
  "A human approves each manifest version and each order with a passkey; until then nothing runs and nothing trades. " +
  "You see only what this identity owns, and never a key.";
