// A human's decision to put a strategy live or take it off. The signer registers a strategy's
// item key and trade key only from one of these, verified with the human's passkey: a row in the
// item store alone never makes it trust a key. An enable carries the whole manifest, whose hash
// the signer computes itself, and the library keys the human chose. Versions 1 and 2 are retired.
import {
  manifestHash,
  registrationProblems,
  type Manifest,
  type RegistrationBody,
} from "./contracts.ts";
import { setup } from "xstate";
import { holding, type HoldEvent } from "./hold.ts";
import type { DecisionStatus } from "./types.ts";
import { verifyApproval } from "./passkey.ts";
import type { PasskeyConfig } from "./passkey.ts";
import type { StoredRegistration } from "./ports.ts";
import type { Env } from "./types.ts";

/** What the signer takes from a verified registration. */
export type Decision =
  | {
      action: "enable";
      strategy: string;
      /** The environment the human chose: where its orders go. */
      env: Env;
      publicKey: string;
      manifest: Manifest;
      manifestHash: string;
      /** The library key id of its trade key. */
      tradeKey: string;
      /** The venue uid of the subaccount its keys belong to. */
      uid: string;
      expiresAt: string;
    }
  | {
      action: "disable";
      strategy: string;
      /** The manifest hash it takes off. */
      manifestHash: string;
      expiresAt: string;
    };

/** The longest an approval may stay usable, so an old one cannot be replayed later. */
export const MAX_LIFETIME_MS = 15 * 60 * 1000;

export type RegistrationCheck = { ok: true; decision: Decision } | { ok: false; reason: string };

function decide(body: RegistrationBody): Decision {
  if (body.action === "enable") {
    return {
      action: "enable",
      strategy: body.strategy,
      env: body.env,
      publicKey: body.item_public_key,
      manifest: body.manifest,
      manifestHash: manifestHash(body.manifest),
      tradeKey: body.keys.trade,
      uid: body.subaccount_uid,
      expiresAt: body.expires_at,
    };
  }
  return {
    action: "disable",
    strategy: body.strategy,
    manifestHash: body.manifest_hash,
    expiresAt: body.expires_at,
  };
}

function formProblem(r: StoredRegistration): string | null {
  const version = (r.body as { version?: unknown } | null)?.version;
  if (version === 1 || version === 2) {
    return "versions 1 and 2 are retired: an enable names the strategy's two keys";
  }
  const problems = registrationProblems({ id: r.id, body: r.body });
  return problems.length === 0 ? null : `schema: ${problems.join("; ")}`;
}

export async function checkRegistration(
  r: StoredRegistration,
  passkey: PasskeyConfig | null,
  now: Date,
): Promise<RegistrationCheck> {
  const problem = formProblem(r);
  if (problem !== null) return { ok: false, reason: problem };
  const body = r.body as RegistrationBody;
  const expires = Date.parse(body.expires_at);
  if (expires <= now.getTime()) return { ok: false, reason: "expired" };
  if (expires - now.getTime() > MAX_LIFETIME_MS) return { ok: false, reason: "expires too late" };
  if (!(await verifyApproval(r.id, r.assertion, passkey))) {
    return { ok: false, reason: "passkey did not verify" };
  }
  return { ok: true, decision: decide(body) };
}

export type RegistrationEvent =
  | { type: "VERIFIED" }
  | { type: "REFUSED"; reason: string }
  /** RELEASE applies it; EXPIRE: it expired before its hold ended. */
  | HoldEvent
  /** Checked again as its hold ended, it may no longer apply: a key removed or refused since. */
  | { type: "DECLINE"; reason: string };

/** What the human reads of a registration, in the message with the buttons and its edits. */
export type RegistrationNotice = "confirm" | "applied" | "undone" | "refused";

/**
 * One registration at the signer, from the item store to applied, undone or refused. Pure, like
 * the order machine: the runtime performs the named effects.
 */
const held = holding({
  RELEASE: {
    target: "applied",
    actions: [
      "apply",
      { type: "receipt", params: { status: "applied" } },
      { type: "notify", params: { kind: "applied" } },
    ],
  },
  UNDO: {
    target: "undone",
    actions: [
      { type: "receipt", params: { status: "undone" } },
      { type: "notify", params: { kind: "undone" } },
    ],
  },
  EXPIRE: {
    target: "refused",
    actions: [
      { type: "receipt", params: { status: "refused", detail: "expired" } },
      { type: "notify", params: { kind: "refused", detail: "refused: expired" } },
    ],
  },
});

export const registrationMachine = setup({
  types: {
    events: {} as RegistrationEvent,
  },
  actions: {
    apply: () => {},
    // The decision's receipt, in the same transaction as what it records.
    receipt: (_, _params: { status: DecisionStatus; detail?: string }) => {},
    alert: (_, _params: { message: string }) => {},
    notify: (_, _params: { kind: RegistrationNotice; detail?: string }) => {},
  },
}).createMachine({
  id: "registration",
  initial: "received",
  states: {
    received: {
      on: {
        VERIFIED: {
          target: "holding",
          actions: { type: "receipt", params: { status: "held" } },
        },
        // Never held: nothing was approved that verified.
        REFUSED: {
          target: "refused",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "refused", detail: event.reason }),
            },
            {
              type: "alert",
              params: ({ event }) => ({ message: `refused: ${event.reason}` }),
            },
          ],
        },
      },
    },
    holding: {
      ...held,
      on: {
        ...held.on,
        DECLINE: {
          target: "refused",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({
                status: "refused" as const,
                detail: event.type === "DECLINE" ? event.reason : "",
              }),
            },
            {
              type: "notify",
              params: ({ event }) => ({
                kind: "refused" as const,
                detail: `refused: ${event.type === "DECLINE" ? event.reason : ""}`,
              }),
            },
          ],
        },
      },
    },
    applied: { type: "final" },
    undone: { type: "final" },
    refused: { type: "final" },
  },
});
