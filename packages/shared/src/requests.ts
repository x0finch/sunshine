// What the owner asks for. The passkey signs `challengeOf(request)`, so nothing on the way can
// change one field of it; the engine checks that against its own copy of the public key.
import { z } from "zod";
import { hashOf, toBase64Url, type Bytes } from "./bytes.ts";

const id = z.uuid();
const name = z.string().min(1).max(80);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const base = { id, expires_at: z.iso.datetime({ precision: 3 }) };

const Signed = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("approve"), target: name, hash }),
  z.strictObject({ ...base, kind: z.literal("roll_back"), target: name, hash }),
  z.strictObject({
    ...base,
    kind: z.literal("command"),
    target: name,
    name,
    value: z.union([z.string().max(200), z.number(), z.boolean(), z.null()]),
  }),
  z.strictObject({ ...base, kind: z.literal("lift"), target: z.literal("engine") }),
  z.strictObject({
    ...base,
    kind: z.literal("sign_order"),
    target: name,
    hash,
    signed_at: z.iso.datetime({ precision: 3 }),
  }),
  z.strictObject({ ...base, kind: z.literal("add_agent"), target: name }),
  z.strictObject({ ...base, kind: z.literal("invite"), target: name }),
]);
const Plain = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("reject_order"), target: name }),
  z.strictObject({ ...base, kind: z.literal("reject_version"), target: name }),
  z.strictObject({ ...base, kind: z.literal("ban"), target: name }),
  z.strictObject({ ...base, kind: z.literal("stop"), target: z.literal("engine") }),
  z.strictObject({ ...base, kind: z.literal("remove_agent"), target: name }),
  z.strictObject({ ...base, kind: z.literal("remove_viewer"), target: name }),
]);

export const OwnerRequest = z.union([Signed, Plain]);
export type OwnerRequest = z.infer<typeof OwnerRequest>;
export type RequestKind = OwnerRequest["kind"];

/** What an agent says to an agent-driven strategy. It comes from no human and may do no more than
 * be heard: the strategy's approved code decides what to make of it. */
export const Telling = z.strictObject({
  ...base,
  kind: z.literal("tell"),
  target: name,
  from: name,
  message: z.record(z.string().max(80), z.json()),
});
export type Telling = z.infer<typeof Telling>;
export const MAX_TELLING = 8_000;

/** These the frontend answers itself; the rest go to the engine. */
export const ANSWERED_HERE: ReadonlySet<RequestKind> = new Set([
  "add_agent",
  "invite",
  "remove_agent",
  "remove_viewer",
]);
const PLAIN: ReadonlySet<RequestKind> = new Set([
  "reject_order",
  "reject_version",
  "ban",
  "stop",
  "remove_agent",
  "remove_viewer",
]);
export const needsPasskey = (kind: RequestKind): boolean => !PLAIN.has(kind);

export const Assertion = z.strictObject({
  credentialId: z.string().max(400),
  authenticatorData: z.string().max(2000),
  clientDataJson: z.string().max(2000),
  signature: z.string().max(400),
});
export type Assertion = z.infer<typeof Assertion>;

/** What the phone sealed for the engine alone: the signed exchange request's headers. */
export const Sealed = z.strictObject({
  key: z.string().max(200),
  iv: z.string().max(40),
  data: z.string().max(4000),
});
export type Sealed = z.infer<typeof Sealed>;

export const Envelope = z.strictObject({
  request: OwnerRequest,
  assertion: Assertion.nullable(),
  sealed: Sealed.nullable(),
});
export type Envelope = z.infer<typeof Envelope>;

export const challengeOf = (request: OwnerRequest): Promise<Bytes> => hashOf(request);
export const challengeText = async (request: OwnerRequest): Promise<string> =>
  toBase64Url(await challengeOf(request));

/** How long the engine may take a request; a signature on an order lives only as long as OKX
 * accepts it. */
export const REQUEST_SECONDS = 120;
