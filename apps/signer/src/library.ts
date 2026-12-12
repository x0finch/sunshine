// The signer's share of the key library (contracts/README.md, "Key library"): a human's
// passkey-signed add or remove of a trade key. An add is opened, checked with OKX and stored
// sealed under its key id; a remove takes the sealed key away. Every outcome is reported in the
// item store's `library_status`. Nothing here puts a key in use: a library key fills no slot
// until a passkey-signed binding names it (bindings.ts).
import type { KeyObject } from "node:crypto";
import {
  libraryKeyProblems,
  libraryStatusProblems,
  openedKeyProblem,
  type LibraryKeyAdd,
  type LibraryKeyRemove,
  type LibraryStatus,
} from "./contracts.ts";
import { openEnvelope, type ApiKey, type Envelope } from "./intake.ts";
import { libraryKeyRefusal, listOf, type KeyConfig, type VenueBook } from "./okx.ts";
import { verifyApproval, type PasskeyConfig } from "./passkey.ts";
import {
  isLibraryRequest,
  type Alerts,
  type KeyRequestStore,
  type LibraryStatusStore,
  type StoredKeyRequest,
} from "./ports.ts";
import { MAX_LIFETIME_MS } from "./registration.ts";
import { shortCode } from "./shortcode.ts";
import type { KeyBindings } from "./bindings.ts";
import type { BindingRow, LibraryEntry, StateDb } from "./state/db.ts";
import type { Bot } from "./telegram.ts";
import { masterKey, sealLibraryKey } from "./vault.ts";
import * as zh from "./zh.ts";

export interface LibraryIntakeDeps {
  /** The signer's key requests (row-level security shows it its own) and its status table. */
  store: KeyRequestStore & LibraryStatusStore;
  /** The signer's own database: the sealed keys and the used request ids. */
  db: StateDb;
  /** SIGNER_MASTER_KEY, hex. */
  masterKey: string;
  /** Only to ask OKX about a key; a library key is never set in it. */
  venues: VenueBook;
  intakeKey: KeyObject;
  passkey: PasskeyConfig | null;
  /** The configured egress IPs; null when none is configured, and then every add is refused. */
  egressIps: readonly string[] | null;
  alerts: Alerts;
  now: () => Date;
  /** The signer's bot: a stored or removed key is a message; a refusal is an alert. */
  telegram?: Bot | null;
  /** Why the signer acts on nothing, or null: then no library request is decided either. */
  halted?: () => string | null;
  /**
   * The trade slots library keys fill. Without it no key is bound, as before bindings: a
   * remove is never refused for a binding, and every status reports none.
   */
  bindings?: KeyBindings;
}

type Reported = NonNullable<LibraryStatus["reported"]>;

type Outcome =
  | { kind: "stored"; entry: LibraryEntry; status: LibraryStatus }
  | {
      kind: "removed";
      entry: LibraryEntry;
      status: LibraryStatus;
      /** The binding of a strategy that is off, which the removal ends. */
      unbinds: BindingRow | null;
    }
  | {
      kind: "refused";
      reason: string;
      /** Null when the request names no key id the status could be filed under. */
      status: LibraryStatus | null;
      /** Whether the request's id is used up: once its passkey verified, unless OKX did not answer. */
      markUsed: boolean;
    };

const HASH = /^[0-9a-f]{64}$/;
const NO_ANSWER = "OKX did not answer the key check";

/** UTC, whole seconds, as every timestamp of the contracts. */
const stamp = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "Z");

type Bound = NonNullable<LibraryStatus["bound"]>;

/** What OKX reported of a key, as the status shows it. Nothing a key can be rebuilt from. */
export function reportedOf(c: KeyConfig): Reported {
  return {
    uid: c.uid,
    is_main: c.uid === "" || c.uid === c.mainUid,
    perm: listOf(c.perm),
    ip: listOf(c.ip),
    okx_label: c.label ?? "",
    acct_type: c.type ?? "",
    ...(c.env === undefined ? {} : { env: c.env }),
  };
}

/**
 * The status of a signer-held key as library_status.schema.json defines it, or null if it would
 * not be valid. A refusal's labels are dropped rather than the refusal left unreported.
 */
export function libraryStatus(
  keyId: string,
  state: LibraryStatus["state"],
  reason: string | null,
  request: string,
  reported: unknown,
  checkedAt: Date,
  bound: Bound | null = null,
): LibraryStatus | null {
  const make = (labels: unknown): LibraryStatus => ({
    version: 1,
    type: "library_status",
    key_id: keyId,
    holder: "signer",
    venue: "okx",
    state,
    reason: reason === null ? null : reason.slice(0, 500),
    checked_at: stamp(checkedAt),
    request,
    reported: labels as Reported | null,
    bound: state === "refused" || state === "removed" ? null : bound,
  });
  const full = make(reported);
  if (libraryStatusProblems(full).length === 0) return full;
  if (state !== "refused") return null;
  const bare = make(null);
  return libraryStatusProblems(bare).length === 0 ? bare : null;
}

/** The status of an entry of the signer's own table, with the slot it fills. */
export const entryStatus = (e: LibraryEntry, bound: Bound | null): LibraryStatus | null =>
  libraryStatus(e.keyId, e.state, e.reason ?? null, e.request, e.reported, e.checkedAt, bound);

export class LibraryIntake {
  private readonly deps: LibraryIntakeDeps;
  private readonly master: Buffer;

  constructor(deps: LibraryIntakeDeps) {
    this.deps = deps;
    this.master = masterKey(deps.masterKey);
  }

  /**
   * Reports every key the signer holds or removed, from its own database: the status table is
   * only a copy, and a write to it lost before a restart is made good here.
   */
  async start(): Promise<void> {
    for (const e of await this.deps.db.libraryEntries()) {
      const status = entryStatus(e, this.boundOf(e.keyId));
      if (status !== null) await this.deps.store.publishLibraryStatus(status);
      else this.deps.alerts.alert(`library key ${e.keyId.slice(0, 12)}: its status is not valid`);
    }
  }

  async tick(): Promise<void> {
    if (this.deps.halted?.() != null) return;
    const requests = (await this.deps.store.keyRequests()).filter(isLibraryRequest);
    for (const r of requests) {
      const outcome = await this.decide(r);
      await this.settle(r, outcome);
    }
  }

  /**
   * What the outcome records. A stored or removed key is committed to the signer's database
   * first, with its request used up, and only then reported. A refusal is reported first and
   * then used up, so a failure between the two decides the request again, as before.
   */
  private async settle(r: StoredKeyRequest, o: Outcome): Promise<void> {
    // Read only for a request that passed the record check: any other body may be anything.
    const expiresAt = () => (r.body as { expires_at: string }).expires_at;
    const id = r.id.slice(0, 12);
    if (o.kind === "refused") {
      if (o.status !== null && !(await this.holds(o.status.key_id))) {
        await this.deps.store.publishLibraryStatus(o.status);
      }
      if (o.markUsed) await this.deps.db.vaultMarkUsed(r.id, expiresAt());
      await this.deps.store.deleteKeyRequest(r.pos);
      this.deps.alerts.alert(`library key request ${id}: refused: ${o.reason}`);
      return;
    }
    const change = {
      vault: { used: [{ request: r.id, expiresAt: expiresAt() }] },
      library: [o.entry],
    };
    const bindings = this.deps.bindings;
    if (o.kind === "removed" && o.unbinds !== null && bindings !== undefined) {
      // The removal, its request used and the unbind's receipt, in one transaction.
      await bindings.unbind(o.unbinds, "unbound: the key was removed from the library", change);
    } else {
      await this.deps.db.commit(change);
    }
    await this.deps.store.publishLibraryStatus(o.status);
    await this.deps.store.deleteKeyRequest(r.pos);
    const fp = o.entry.keyId.slice(0, 12);
    const bot = this.deps.telegram;
    if (bot != null) {
      bot.send(zh.libraryOutcome(shortCode(r.id), fp, o.kind, o.status.reported));
    } else {
      this.deps.alerts.alert(`library key request ${id}: trade key ${fp} ${o.kind}`);
    }
  }

  /**
   * Whether the key is stored here. A refused request never changes what is said of a stored
   * key, nor takes it away: only a remove, signed with the passkey, does.
   */
  private async holds(keyId: string): Promise<boolean> {
    const entries = await this.deps.db.libraryEntries();
    return entries.some((e) => e.keyId === keyId && e.state !== "removed");
  }

  /** The slot the key fills, or null. */
  private boundOf(keyId: string): Bound | null {
    const b = this.deps.bindings?.boundTo(keyId) ?? null;
    return b === null ? null : { strategy: b.strategy, slot: b.slot };
  }

  private async decide(r: StoredKeyRequest): Promise<Outcome> {
    const now = this.deps.now();
    const body = r.body as Partial<LibraryKeyAdd | LibraryKeyRemove> | null;
    const keyId = typeof body?.key_id === "string" && HASH.test(body.key_id) ? body.key_id : null;
    const refuse = (
      reason: string,
      markUsed = false,
      reported: Reported | null = null,
    ): Outcome => {
      const status =
        keyId === null || !HASH.test(r.id)
          ? null
          : libraryStatus(keyId, "refused", reason, r.id, reported, now);
      return { kind: "refused", reason, status, markUsed };
    };

    const record =
      r.envelope == null ? { id: r.id, body } : { id: r.id, body, envelope: r.envelope };
    const problems = libraryKeyProblems(record);
    if (problems.length > 0) return refuse(problems.join("; ").slice(0, 400));
    const valid = body as LibraryKeyAdd | LibraryKeyRemove;
    if (valid.recipient !== "signer") return refuse(`addressed to the ${valid.recipient}`);
    if (Date.parse(valid.expires_at) <= now.getTime()) return refuse("expired");
    // As for a registration: a signed record held back by the console and delivered much later
    // is not acted on.
    if (Date.parse(valid.expires_at) - now.getTime() > MAX_LIFETIME_MS) {
      return refuse("expires too late");
    }
    if (await this.deps.db.vaultUsed(r.id)) return refuse("request already used");
    if (!(await verifyApproval(r.id, r.assertion, this.deps.passkey))) {
      return refuse("passkey did not verify");
    }
    // The human signed it: from here a refusal uses the request up, unless OKX did not answer.
    if (valid.action === "remove") return this.remove(r.id, valid, now, refuse);
    return this.add(r.id, valid, r.envelope as Envelope, now, refuse);
  }

  private async remove(
    request: string,
    body: LibraryKeyRemove,
    now: Date,
    refuse: (reason: string, markUsed?: boolean) => Outcome,
  ): Promise<Outcome> {
    const held = (await this.deps.db.libraryEntries()).find(
      (e) => e.keyId === body.key_id && e.state !== "removed",
    );
    if (held === undefined) return refuse("the key is not in the library", true);
    const bound = this.boundKeyRefusal(body.key_id);
    if (bound !== null) return refuse(bound, true);
    const status = libraryStatus(body.key_id, "removed", null, request, held.reported, now);
    if (status === null) return refuse("the key's status is not valid", true);
    const entry: LibraryEntry = {
      keyId: body.key_id,
      state: "removed",
      sealed: null,
      request,
      reported: held.reported,
      checkedAt: now,
    };
    return {
      kind: "removed",
      entry,
      status,
      unbinds: this.deps.bindings?.boundTo(body.key_id) ?? null,
    };
  }

  /**
   * Why a key may not be removed because a strategy's slot uses it, or null. A key bound to a
   * slot of an enabled strategy stays: the human binds the slot to another key or takes the
   * strategy off first. One bound to a strategy that is off is unbound with the removal, unless
   * an order of that strategy is still at the venue, which only this key may query and cancel.
   */
  private boundKeyRefusal(keyId: string): string | null {
    return this.deps.bindings?.removalRefusal(keyId) ?? null;
  }

  private async add(
    request: string,
    body: LibraryKeyAdd,
    envelope: Envelope,
    now: Date,
    refuse: (reason: string, markUsed?: boolean, reported?: Reported | null) => Outcome,
  ): Promise<Outcome> {
    // Fail closed: without the egress IPs no key's bound IPs can be checked.
    const egress = this.deps.egressIps;
    if (egress === null || egress.length === 0) {
      return refuse("the signer's egress IPs are not configured", true);
    }
    let key: ApiKey;
    try {
      key = openEnvelope(envelope, this.deps.intakeKey, "signer");
    } catch {
      return refuse("envelope did not open", true);
    }
    const opened = openedKeyProblem(body, key.apiKey);
    if (opened !== null) return refuse(opened, true);
    // Live first, then demo on 50101: the status records the environment that answered.
    const { answer } = await this.deps.venues.detect(key);
    if (answer.kind === "none") return refuse(NO_ANSWER);
    // OKX said the key cannot be used: as definite as any other refusal.
    if (answer.kind === "dead") return refuse(answer.reason, true);
    const config = answer.config;
    const reported = reportedOf(config);
    const refusal = libraryKeyRefusal(config, egress);
    if (refusal !== null) return refuse(refusal, true, reported);
    const status = libraryStatus(
      body.key_id,
      "stored",
      null,
      request,
      reported,
      now,
      this.boundOf(body.key_id),
    );
    if (status === null) {
      return refuse("OKX's answer about the key is not one the library can report", true);
    }
    const entry: LibraryEntry = {
      keyId: body.key_id,
      state: "stored",
      sealed: sealLibraryKey(this.master, key, body.key_id),
      request,
      reported,
      checkedAt: now,
    };
    return { kind: "stored", entry, status };
  }
}
