// What a service is, whichever it is, and what most of them ask for alike.
import { z } from "zod";
import type { SecretSpec } from "@sunshine/exchanges/request";

/** What a tool is, for whoever approves, calls or runs it: the types of all three come from it. */
export interface ToolSpec<Secret extends string = string> {
  /** What approving it lets the strategy do, in the owner's words. */
  title: string;
  /** What an agent is told of it; empty for one that has no line of its own. */
  guide: string;
  /** Which of the service's secrets it takes, the platform's own use of them included. */
  secrets: readonly Secret[];
  /** Whether a stranger reads what it is called with. The manifest then says what that is. */
  outside: boolean;
  /** Tools of the same service that are approved with it and have no line of their own. */
  brings?: readonly string[];
  input: z.ZodType;
  output: z.ZodType;
}
/** What it is run with, and what it may give back. */
export type InputOf<T extends ToolSpec> = z.output<T["input"]>;
export type OutputOf<T extends ToolSpec> = z.input<T["output"]>;
export interface ServiceSpec {
  secrets: Record<string, SecretSpec>;
  tools: Record<string, ToolSpec>;
}

const Words = z
  .record(z.string(), z.unknown())
  .nullish()
  .transform((q) => Object.fromEntries(Object.entries(q ?? {}).map(([k, v]) => [k, String(v)])));
/** One question, by its path. */
export const Read = z.strictObject({ path: z.string(), query: Words });
/** Asking for an order and following it. */
export const Orders = {
  propose: {
    input: z.strictObject({
      kind: z.enum(["open", "close"], 'kind is "open" or "close"'),
      /** What an order holds is for the exchange to say. */
      order: z.record(z.string(), z.unknown(), "an order is an object"),
      why: z.string("why is a text"),
      minutes: z.number("minutes is a number").default(30),
    }),
    output: z.object({ orderId: z.string() }),
  },
  follow: {
    input: z.strictObject({ orderId: z.unknown().transform(String) }),
    output: z.void(),
  },
};
