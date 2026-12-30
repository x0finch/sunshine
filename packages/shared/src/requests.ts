// What the owner asks for. The passkey signs `challengeOf(request)`, so nothing on the way can
// change one field of it; the engine checks that against its own copy of the public key.
import { z } from "zod";
import { hashOf, toBase64Url, type Bytes } from "./bytes.ts";

const id = z.uuid();
const name = z.string().min(1).max(80);
const label = z.string().trim().min(1).max(40);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
/** The key chosen for each secret a strategy needs, by the capability's own name of it. */
const Keys = z.record(name, id);
export type Keys = z.infer<typeof Keys>;
const base = { id, expiresAt: z.iso.datetime({ precision: 3 }) };

const Input = z.record(z.string().max(40), z.union([z.string().max(200), z.number()]));
export type Input = z.infer<typeof Input>;

const Signed = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("approve"), target: name, hash, keys: Keys }),
  z.strictObject({ ...base, kind: z.literal("rollBack"), target: name, hash }),
  z.strictObject({
    ...base,
    kind: z.literal("command"),
    target: name,
    name,
    /** What the button takes, by name, as the owner read it in the platform's question; null when it
     * takes nothing. */
    value: Input.nullable(),
  }),
  z.strictObject({ ...base, kind: z.literal("lift"), target: z.literal("engine") }),
  z.strictObject({
    ...base,
    kind: z.literal("signOrder"),
    target: name,
    hash,
    signedAt: z.iso.datetime({ precision: 3 }),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("addKey"),
    target: id,
    /** Empty when the owner gave none: the engine then finds one. */
    name: z.string().trim().max(40),
    /** Which of the capability's keys it is, by the name the capability gave it. */
    secret: name,
    capability: name,
    signedAt: z.iso.datetime({ precision: 3 }),
  }),
  /** Uses a trade key for one question, so the exchange does not stop it for lying unused. */
  z.strictObject({
    ...base,
    kind: z.literal("useKey"),
    target: id,
    signedAt: z.iso.datetime({ precision: 3 }),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("setParams"),
    target: name,
    params: Input.refine((p) => Object.keys(p).length > 0),
  }),
  z.strictObject({ ...base, kind: z.literal("setKeys"), target: name, keys: Keys }),
  z.strictObject({ ...base, kind: z.literal("addAgent"), target: name }),
  z.strictObject({ ...base, kind: z.literal("invite"), target: name }),
]);
const Plain = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("rejectOrder"), target: name }),
  z.strictObject({
    ...base,
    kind: z.literal("rejectVersion"),
    target: name,
    /** Why, for whoever submitted it; it may be left empty. */
    reason: z.string().max(200).default(""),
  }),
  z.strictObject({ ...base, kind: z.literal("ban"), target: name }),
  z.strictObject({ ...base, kind: z.literal("stop"), target: z.literal("engine") }),
  z.strictObject({ ...base, kind: z.literal("rename"), target: name, name: label }),
  z.strictObject({ ...base, kind: z.literal("removeKey"), target: name }),
  z.strictObject({ ...base, kind: z.literal("removeAgent"), target: name }),
  z.strictObject({ ...base, kind: z.literal("removeViewer"), target: name }),
]);

export const OwnerRequest = z.union([Signed, Plain]);
export type OwnerRequest = z.infer<typeof OwnerRequest>;
export type RequestKind = OwnerRequest["kind"];

/** What an agent says to a strategy that hears one. It comes from no human and may do no more than
 * be heard: the strategy's approved code decides what to make of it. */
export const Telling = z.strictObject({
  ...base,
  kind: z.literal("tell"),
  target: name,
  from: name,
  /** Which action of the strategy it is for. */
  action: z.string().min(1).max(40),
  message: z.record(z.string().max(80), z.json()),
});
export type Telling = z.infer<typeof Telling>;
export const MAX_TELLING = 8_000;

/** These the frontend answers itself; the rest go to the engine. */
export const ANSWERED_HERE: ReadonlySet<RequestKind> = new Set([
  "addAgent",
  "invite",
  "removeAgent",
  "removeViewer",
]);
const PLAIN: ReadonlySet<RequestKind> = new Set([
  "rejectOrder",
  "rejectVersion",
  "ban",
  "stop",
  "rename",
  "removeKey",
  "removeAgent",
  "removeViewer",
]);
/** These carry something the phone sealed for the engine: a signed order, a signed question or a key. */
export const SEALED: ReadonlySet<RequestKind> = new Set(["signOrder", "addKey", "useKey"]);
export const needsPasskey = (kind: RequestKind): boolean => !PLAIN.has(kind);

export const Assertion = z.strictObject({
  credentialId: z.string().max(400),
  authenticatorData: z.string().max(2000),
  clientDataJson: z.string().max(2000),
  signature: z.string().max(400),
});
export type Assertion = z.infer<typeof Assertion>;

/** What the phone sealed for the engine alone: a signed exchange request's headers, or a read-only key. */
export const Sealed = z.strictObject({
  key: z.string().max(200),
  iv: z.string().max(40),
  data: z.string().max(4000),
});
export type Sealed = z.infer<typeof Sealed>;

/** A trade key under the secret of the administrator's passkey: nobody else can open it. */
export const Locked = z.strictObject({
  credential: z.string().max(400),
  iv: z.string().max(40),
  data: z.string().max(4000),
});
export type Locked = z.infer<typeof Locked>;

export const Envelope = z.strictObject({
  request: OwnerRequest,
  assertion: Assertion.nullable(),
  sealed: Sealed.nullable(),
  /** The trade key to keep, only when one is added. */
  locked: Locked.nullable(),
});
export type Envelope = z.infer<typeof Envelope>;

/** What a key is sealed to the engine with, so it cannot be moved to another entry or purpose. */
export const keyBinding = (k: {
  target: string;
  secret: string;
  capability: string;
}): Promise<Bytes> =>
  // In the words it was first sealed with: a key sealed then is opened with the same.
  hashOf({ key: k.target, role: k.secret, venue: k.capability });
export const challengeOf = (request: OwnerRequest): Promise<Bytes> => hashOf(request);
export const challengeText = async (request: OwnerRequest): Promise<string> =>
  toBase64Url(await challengeOf(request));

/** How long the engine may take a request; a signature on an order lives only as long as OKX
 * accepts it. */
export const REQUEST_SECONDS = 120;
/** The emergency stop waits for an engine that is away: letting it lapse would let orders go. */
export const STOP_SECONDS = 86_400;
export const secondsFor = (kind: RequestKind): number =>
  kind === "stop" ? STOP_SECONDS : REQUEST_SECONDS;
