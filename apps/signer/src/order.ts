// The life of one item at the signing machine. Pure: every effect is a named action the
// runtime performs. Paste the machine into stately.ai/viz to see it drawn.
import { assign, setup } from "xstate";
import { holding, type HoldEvent } from "./hold.ts";

export interface OrderContext {
  item: string;
  venueOrderId: string | null;
  filled: string;
  avgPrice: string | null;
  /** Placements sent; one confirmed absent at the venue may be sent again. */
  attempts: number;
}

export type OrderEvent =
  /** Every check of the record passed; a cancel goes on without anyone's approval. */
  | { type: "CHECKED"; cancel: boolean }
  | { type: "CHECK_FAILED"; reason: string }
  /**
   * Not checked yet, because what it needs is a moment away: its strategy's enable is in its
   * hold, or the trade key for its slot was entered and is not settled.
   */
  | { type: "WAIT_FOR_ENABLE" }
  | { type: "WAIT_FOR_KEY" }
  /** What it waited for settled, either way: it is checked now. */
  | { type: "WAITED" }
  | { type: "APPROVE" }
  /**
   * A close, or a reprice of one, that names a close request in effect (#72): placed at once,
   * without an approval of its own; the request was signed and held already.
   */
  | { type: "LET_THROUGH"; detail: string }
  /** The hold ended, or a human tapped place now: the rules passed once more. Undo takes it back. */
  | HoldEvent
  | { type: "DECLINE"; reason: string }
  | { type: "VOID"; reason: string }
  | { type: "SENT"; venueOrderId: string }
  | { type: "SEND_REFUSED"; reason: string }
  /** The signer itself does not send it: tighten-only reached it before the venue did. */
  | { type: "WITHHOLD"; reason: string }
  | { type: "SEND_UNKNOWN" }
  | { type: "LIVE"; venueOrderId: string }
  | { type: "NOT_FOUND" }
  | { type: "QUERY_FAILED" }
  | { type: "PARTIAL_FILL"; filled: string; avgPrice: string }
  | { type: "DONE"; filled: string; avgPrice: string | null }
  | { type: "CANCEL" };

/** What the human reads in Telegram; the runtime words it (zh.ts) and decides send or edit. */
export type NoticeKind =
  | "digest"
  | "refused"
  | "confirm"
  | "placed"
  | "voided"
  | "expired"
  | "withdrawn"
  | "notPlaced";

export type ReceiptStatus =
  | "accepted"
  | "rejected"
  | "sent"
  | "working"
  | "filled"
  | "canceled"
  | "expired"
  | "voided";

// A placement the venue never saw is sent at most this many times before a human looks.
const MAX_ATTEMPTS = 2;

const held = holding({
  RELEASE: "atVenue",
  UNDO: {
    target: "voided",
    actions: [
      { type: "receipt", params: { status: "voided", detail: "approval undone" } },
      { type: "notify", params: { kind: "voided" } },
    ],
  },
  EXPIRE: {
    target: "expired",
    actions: [
      { type: "receipt", params: { status: "expired" } },
      { type: "notify", params: { kind: "expired" } },
    ],
  },
});

export const orderMachine = setup({
  types: {
    context: {} as OrderContext,
    events: {} as OrderEvent,
    input: {} as { item: string },
  },
  actions: {
    // The runtime supplies these with machine.provide(); here they only name the effect.
    receipt: (_, _params: { status: ReceiptStatus; detail?: string }) => {},
    place: () => {},
    query: () => {},
    cancel: () => {},
    alert: (_, _params: { message: string }) => {},
    notify: (_, _params: { kind: NoticeKind; detail?: string }) => {},
  },
  guards: {
    retriesLeft: ({ context }) => context.attempts < MAX_ATTEMPTS,
    isCancel: ({ event }) => event.type === "CHECKED" && event.cancel,
    anythingFilled: ({ event }) => event.type === "DONE" && event.filled !== "0",
  },
}).createMachine({
  id: "order",
  context: ({ input }) => ({
    item: input.item,
    venueOrderId: null,
    filled: "0",
    avgPrice: null,
    attempts: 0,
  }),
  // A record enters as it came from the item store, stored before any check.
  initial: "received",
  states: {
    received: {
      // Waiting is not stored: after a restart the item is checked, and waits again if it must.
      initial: "unchecked",
      states: {
        unchecked: {},
        waitingForEnable: {},
        waitingForKey: {},
      },
      on: {
        WAIT_FOR_ENABLE: ".waitingForEnable",
        WAIT_FOR_KEY: ".waitingForKey",
        WAITED: ".unchecked",
        CHECKED: [
          // Cancelling only reduces risk, so it needs no one's approval.
          {
            guard: "isCancel",
            target: "atVenue",
            actions: { type: "receipt", params: { status: "accepted" } },
          },
          {
            target: "awaitingApproval",
            actions: { type: "notify", params: { kind: "digest" } },
          },
        ],
        CHECK_FAILED: {
          target: "rejected",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "rejected", detail: event.reason }),
            },
            { type: "notify", params: ({ event }) => ({ kind: "refused", detail: event.reason }) },
          ],
        },
      },
    },
    awaitingApproval: {
      on: {
        // Nothing reaches the venue until the chance to undo the approval has passed.
        APPROVE: {
          target: "holding",
          actions: { type: "receipt", params: { status: "accepted" } },
        },
        LET_THROUGH: {
          target: "atVenue",
          actions: {
            type: "receipt",
            params: ({ event }) => ({ status: "accepted", detail: event.detail }),
          },
        },
        DECLINE: {
          target: "rejected",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "rejected", detail: event.reason }),
            },
            { type: "notify", params: ({ event }) => ({ kind: "refused", detail: event.reason }) },
          ],
        },
        EXPIRE: {
          target: "expired",
          actions: [
            { type: "receipt", params: { status: "expired" } },
            { type: "notify", params: { kind: "expired" } },
          ],
        },
        // Withdrawn by the strategy's cancel before anyone approved it.
        VOID: {
          target: "voided",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "voided", detail: event.reason }),
            },
            { type: "notify", params: { kind: "withdrawn" } },
          ],
        },
      },
    },
    // Approved, and nothing sent yet: the human may still take the approval back.
    holding: {
      ...held,
      on: {
        ...held.on,
        // The rules, checked again when the hold ends, failed.
        DECLINE: {
          target: "rejected",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "rejected", detail: event.reason }),
            },
            { type: "notify", params: ({ event }) => ({ kind: "refused", detail: event.reason }) },
          ],
        },
        // A strategy's cancel withdraws an item in its hold like one still waiting.
        VOID: {
          target: "voided",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "voided", detail: event.reason }),
            },
            { type: "notify", params: { kind: "withdrawn" } },
          ],
        },
      },
    },
    atVenue: {
      initial: "sending",
      // The venue's final word, from the order stream or a query, ends the order in any substate.
      on: {
        DONE: [
          {
            guard: "anythingFilled",
            target: "filled",
            actions: [
              assign({
                filled: ({ event }) => event.filled,
                avgPrice: ({ event }) => event.avgPrice,
              }),
              { type: "receipt", params: { status: "filled" } },
            ],
          },
          { target: "canceled", actions: { type: "receipt", params: { status: "canceled" } } },
        ],
        PARTIAL_FILL: {
          actions: [
            assign({
              filled: ({ event }) => event.filled,
              avgPrice: ({ event }) => event.avgPrice,
            }),
            { type: "receipt", params: { status: "working" } },
          ],
        },
      },
      states: {
        sending: {
          entry: [assign({ attempts: ({ context }) => context.attempts + 1 }), "place"],
          on: {
            SENT: {
              target: "working",
              actions: [
                assign({ venueOrderId: ({ event }) => event.venueOrderId }),
                { type: "receipt", params: { status: "sent" } },
                { type: "notify", params: { kind: "placed" } },
              ],
            },
            SEND_REFUSED: {
              target: "#order.rejected",
              actions: [
                {
                  type: "receipt",
                  params: ({ event }) => ({ status: "rejected", detail: `venue: ${event.reason}` }),
                },
                {
                  type: "notify",
                  params: ({ event }) => ({ kind: "notPlaced", detail: `venue: ${event.reason}` }),
                },
                {
                  type: "alert",
                  params: ({ event }) => ({ message: `venue refused the order: ${event.reason}` }),
                },
              ],
            },
            WITHHOLD: {
              target: "#order.rejected",
              actions: [
                {
                  type: "receipt",
                  params: ({ event }) => ({ status: "rejected", detail: event.reason }),
                },
                {
                  type: "notify",
                  params: ({ event }) => ({ kind: "notPlaced", detail: event.reason }),
                },
              ],
            },
            // A timeout or dropped connection: the order may exist. Ask; never resend blind.
            SEND_UNKNOWN: "uncertain",
          },
        },
        uncertain: {
          entry: "query",
          on: {
            LIVE: {
              target: "working",
              actions: [
                assign({ venueOrderId: ({ event }) => event.venueOrderId }),
                { type: "receipt", params: { status: "sent" } },
                { type: "notify", params: { kind: "placed" } },
              ],
            },
            NOT_FOUND: [
              { guard: "retriesLeft", target: "sending" },
              {
                target: "stuck",
                actions: { type: "alert", params: { message: "order not placed after retries" } },
              },
            ],
            QUERY_FAILED: {
              target: "stuck",
              actions: {
                type: "alert",
                params: { message: "cannot tell whether the order exists" },
              },
            },
          },
        },
        working: {
          on: { CANCEL: "canceling" },
        },
        canceling: {
          entry: "cancel",
        },
        // The signer cannot tell whether an order exists, so it sends nothing more for this
        // item until the venue answers or a human checks.
        // Once the venue shows it after all, it is placed as far as anyone is told: the
        // strategy learns of it from the same receipt as any other send.
        stuck: {
          on: {
            LIVE: {
              target: "working",
              actions: [
                assign({ venueOrderId: ({ event }) => event.venueOrderId }),
                { type: "receipt", params: { status: "sent" } },
                { type: "notify", params: { kind: "placed" } },
              ],
            },
          },
        },
      },
    },
    filled: { type: "final" },
    canceled: { type: "final" },
    rejected: { type: "final" },
    expired: { type: "final" },
    voided: { type: "final" },
  },
});
