import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { initialTransition, transition } from "xstate";
import type { SnapshotFrom } from "xstate";
import { orderMachine } from "../src/order.ts";
import type { OrderEvent } from "../src/order.ts";

type Snapshot = SnapshotFrom<typeof orderMachine>;

/**
 * Runs events from an item whose checks passed and returns the final snapshot and every effect
 * named on the way.
 */
function run(...events: OrderEvent[]): { state: Snapshot; effects: string[] } {
  let [state, actions] = initialTransition(orderMachine, { item: "a".repeat(64) });
  [state, actions] = transition(orderMachine, state, { type: "CHECKED", cancel: false });
  const effects: string[] = [];
  const record = (list: typeof actions) => {
    for (const a of list) {
      if (a.type === "receipt") effects.push(`receipt:${(a.params as { status: string }).status}`);
      else if (a.type === "notify") effects.push(`notify:${(a.params as { kind: string }).kind}`);
      else effects.push(a.type);
    }
  };
  record(actions);
  for (const event of events) {
    [state, actions] = transition(orderMachine, state, event);
    record(actions);
  }
  return { state, effects };
}

describe("order machine", () => {
  it("waits for approval and sends nothing before it but the digest", () => {
    const { state, effects } = run();
    expect(state.value).toBe("awaitingApproval");
    expect(effects).toEqual(["notify:digest"]);
  });

  it("holds an approved item and places it only when released", () => {
    const held = run({ type: "APPROVE" });
    expect(held.state.value).toBe("holding");
    expect(held.effects).toEqual(["notify:digest", "receipt:accepted", "notify:confirm"]);
    const undone = run({ type: "APPROVE" }, { type: "UNDO" }, { type: "RELEASE" });
    expect(undone.state.value).toBe("voided");
    expect(undone.effects).not.toContain("place");
    const expired = run({ type: "APPROVE" }, { type: "EXPIRE" }, { type: "RELEASE" });
    expect(expired.state.value).toBe("expired");
    expect(expired.effects).not.toContain("place");
  });

  it("places once on approval and ends filled", () => {
    const { state, effects } = run(
      { type: "APPROVE" },
      { type: "RELEASE" },
      { type: "SENT", venueOrderId: "1" },
      { type: "PARTIAL_FILL", filled: "5", avgPrice: "0.015" },
      { type: "DONE", filled: "12", avgPrice: "0.0155" },
    );
    expect(state.value).toBe("filled");
    expect(state.context.filled).toBe("12");
    expect(effects).toEqual([
      "notify:digest",
      "receipt:accepted",
      "notify:confirm",
      "place",
      "receipt:sent",
      "notify:placed",
      "receipt:working",
      "receipt:filled",
    ]);
  });

  it("asks the venue after an unknown send and never resends blind", () => {
    const { state, effects } = run(
      { type: "APPROVE" },
      { type: "RELEASE" },
      { type: "SEND_UNKNOWN" },
    );
    expect(state.value).toEqual({ atVenue: "uncertain" });
    expect(effects).toEqual([
      "notify:digest",
      "receipt:accepted",
      "notify:confirm",
      "place",
      "query",
    ]);
  });

  it("resends only after the venue confirms the order is absent, then stops", () => {
    const { state, effects } = run(
      { type: "APPROVE" },
      { type: "RELEASE" },
      { type: "SEND_UNKNOWN" },
      { type: "NOT_FOUND" },
      { type: "SEND_UNKNOWN" },
      { type: "NOT_FOUND" },
    );
    expect(state.value).toEqual({ atVenue: "stuck" });
    expect(effects.filter((e) => e === "place")).toHaveLength(2);
    expect(effects.at(-1)).toBe("alert");
  });

  it("stops when the venue cannot be asked", () => {
    const { state } = run(
      { type: "APPROVE" },
      { type: "RELEASE" },
      { type: "SEND_UNKNOWN" },
      { type: "QUERY_FAILED" },
    );
    expect(state.value).toEqual({ atVenue: "stuck" });
  });

  it("finds a live order after an unknown send", () => {
    const { state } = run(
      { type: "APPROVE" },
      { type: "RELEASE" },
      { type: "SEND_UNKNOWN" },
      { type: "LIVE", venueOrderId: "9" },
    );
    expect(state.value).toEqual({ atVenue: "working" });
    expect(state.context.venueOrderId).toBe("9");
  });

  it("cancels, and a fill that wins the race is kept", () => {
    const canceled = run(
      { type: "APPROVE" },
      { type: "RELEASE" },
      { type: "SENT", venueOrderId: "1" },
      { type: "CANCEL" },
      { type: "DONE", filled: "0", avgPrice: null },
    );
    expect(canceled.state.value).toBe("canceled");
    expect(canceled.effects).toContain("cancel");
    const raced = run(
      { type: "APPROVE" },
      { type: "RELEASE" },
      { type: "SENT", venueOrderId: "1" },
      { type: "CANCEL" },
      { type: "DONE", filled: "3", avgPrice: "0.015" },
    );
    expect(raced.state.value).toBe("filled");
  });

  it("ends without reaching the venue when declined, expired or voided", () => {
    expect(run({ type: "DECLINE", reason: "no" }).state.value).toBe("rejected");
    expect(run({ type: "EXPIRE" }).state.value).toBe("expired");
    expect(run({ type: "VOID", reason: "chain" }).effects).toEqual([
      "notify:digest",
      "receipt:voided",
      "notify:withdrawn",
    ]);
  });

  it("ignores venue events before approval and approval after the end", () => {
    expect(run({ type: "SENT", venueOrderId: "1" }).state.value).toBe("awaitingApproval");
    const done = run({ type: "DECLINE", reason: "no" }, { type: "APPROVE" });
    expect(done.state.value).toBe("rejected");
    expect(done.effects).toEqual(["notify:digest", "receipt:rejected", "notify:refused"]);
  });

  it("treats a venue refusal as final", () => {
    const { state, effects } = run(
      { type: "APPROVE" },
      { type: "RELEASE" },
      { type: "SEND_REFUSED", reason: "51008" },
    );
    expect(state.value).toBe("rejected");
    expect(effects.filter((e) => e === "place")).toHaveLength(1);
  });
});

describe("the order machine and contracts/receipt_statuses.json", () => {
  const contract = JSON.parse(
    readFileSync(new URL("../../../contracts/receipt_statuses.json", import.meta.url), "utf8"),
  ) as { statuses: { id: string; of: string; final?: boolean }[] };
  const orders = contract.statuses.filter((s) => s.of === "order");

  it("ends an order only in a state named by a final receipt status", () => {
    const finals = Object.entries(orderMachine.config.states ?? {})
      .filter(([, s]) => s.type === "final")
      .map(([name]) => name);
    expect(new Set(finals)).toEqual(new Set(orders.filter((s) => s.final).map((s) => s.id)));
  });

  it("writes only the order statuses the contract defines", () => {
    const written = new Set<string>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (node === null || typeof node !== "object") return;
      const n = node as { type?: unknown; params?: unknown };
      if (n.type === "receipt" && typeof n.params === "object" && n.params !== null)
        written.add((n.params as { status: string }).status);
      Object.values(node).forEach(walk);
    };
    walk(orderMachine.config);
    // Statuses chosen at run time (a function's params) are checked by the cases above.
    expect([...written].every((s) => orders.some((o) => o.id === s))).toBe(true);
    expect(written.size).toBeGreaterThan(0);
  });
});
