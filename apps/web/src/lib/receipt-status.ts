// A signer receipt's status, per contracts/receipt_statuses.json: the one word the console names
// it by and whether it is marked as a refusal, wherever a receipt is shown. The steps an order's
// timeline adds before the signer's receipts are the console's own and listed here beside them.
import definition from "../../../../contracts/receipt_statuses.json";

export type ReceiptStatus =
  | "accepted"
  | "rejected"
  | "sent"
  | "working"
  | "filled"
  | "canceled"
  | "expired"
  | "voided"
  | "held"
  | "applied"
  | "undone"
  | "refused"
  | "chain_head";

/** The console's own steps of an order's timeline, before or beside the signer's receipts. */
export type ConsoleStep = "requested" | "submitted" | "rejected_by_human";

interface Entry {
  id: ReceiptStatus;
  label: string;
  refusal: boolean;
}

const RECEIPTS = definition.statuses as Entry[];

const STEPS: Record<ConsoleStep, { label: string; refusal: boolean }> = {
  requested: { label: "已请求", refusal: false },
  submitted: { label: "已提交", refusal: false },
  rejected_by_human: { label: "你已拒绝", refusal: true },
};

const ALL: ReadonlyMap<string, { label: string; refusal: boolean }> = new Map([
  ...RECEIPTS.map((s) => [s.id, s] as const),
  ...Object.entries(STEPS),
]);

/** The status in a word; one the console does not know shows as written. */
export const statusWord = (status: string): string => ALL.get(status)?.label ?? status;

/** Whether the status is a refusal, which the console marks in red and explains. */
export const isRefusal = (status: string): boolean => ALL.get(status)?.refusal === true;
