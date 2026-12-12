import { asc, eq, gt, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { Sealed } from "../codec.ts";
import type { LibraryStatus } from "../contracts.ts";
import type {
  ItemStore,
  KeyRequestStore,
  LibraryStatusStore,
  StoredApproval,
  StoredItem,
  StoredKeyRequest,
  StoredRegistration,
} from "../ports.ts";
import type { ReceiptBody } from "../types.ts";
import type { CloseRequestStore, RequestOutcome, StoredCloseRequest } from "../close-request.ts";
import type { InForce, LimitChangeStore, StoredLimitChange } from "../limits.ts";
import type { ResumeStore, StoredResume } from "../resume.ts";
import {
  approvals,
  items,
  keyRequests,
  libraryStatus,
  receipts,
  registrations,
  closeRequests,
  limitChanges,
  limitsInForce,
  requestOutcomes,
  requestUndos,
  resumes,
  signerPasskey,
  signerStatus,
} from "./schema.ts";

export class PgItemStore
  implements
    ItemStore,
    KeyRequestStore,
    ResumeStore,
    LibraryStatusStore,
    CloseRequestStore,
    LimitChangeStore
{
  /** Limit changes after `pos`, oldest first (#72); a lowering has no assertion. */
  async limitChangesAfter(pos: number): Promise<StoredLimitChange[]> {
    const rows = await this.db
      .select()
      .from(limitChanges)
      .where(gt(limitChanges.pos, pos))
      .orderBy(asc(limitChanges.pos));
    return rows.map((r) => ({
      pos: r.pos,
      id: r.id,
      body: r.body,
      assertion:
        r.credentialId === null ||
        r.authenticatorData === null ||
        r.clientDataJson === null ||
        r.signature === null
          ? null
          : {
              credentialId: r.credentialId,
              authenticatorData: r.authenticatorData,
              clientDataJson: r.clientDataJson,
              signature: r.signature,
            },
    }));
  }

  /** Reports the values in force for the console, replacing the signer's earlier rows. */
  async publishLimits(rows: InForce[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db
      .insert(limitsInForce)
      .values(rows)
      .onConflictDoUpdate({
        target: [limitsInForce.strategy, limitsInForce.limit],
        set: {
          manifest: sql`excluded.manifest`,
          value: sql`excluded.value`,
          setBy: sql`excluded.set_by`,
          request: sql`excluded.request`,
          setAt: sql`excluded.set_at`,
        },
      });
  }

  /** Close requests after `pos`, oldest first (#72). */
  async closeRequestsAfter(pos: number): Promise<StoredCloseRequest[]> {
    const rows = await this.db
      .select()
      .from(closeRequests)
      .where(gt(closeRequests.pos, pos))
      .orderBy(asc(closeRequests.pos));
    return rows.map((r) => ({
      pos: r.pos,
      id: r.id,
      body: r.body,
      assertion: {
        credentialId: r.credentialId,
        authenticatorData: r.authenticatorData,
        clientDataJson: r.clientDataJson,
        signature: r.signature,
      },
    }));
  }

  /** Which of these requests a human undid (#72). */
  async undone(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.db
      .select({ request: requestUndos.request })
      .from(requestUndos)
      .where(inArray(requestUndos.request, ids));
    return new Set(rows.map((r) => r.request));
  }

  /** Records an undo from the signer's Telegram button; the first record of a request stays. */
  async recordUndo(id: string, by: string): Promise<void> {
    await this.db.insert(requestUndos).values({ request: id, undoneBy: by }).onConflictDoNothing();
  }

  /** What became of a request held here, for the console (#72); the first record stays. */
  async recordOutcome(o: RequestOutcome): Promise<void> {
    await this.db
      .insert(requestOutcomes)
      .values({ ...o, writer: "signer" })
      .onConflictDoNothing();
  }

  /** The signer's resumes: row-level security shows it only those for the signer. */
  async resumes(): Promise<StoredResume[]> {
    const rows = await this.db.select().from(resumes).orderBy(asc(resumes.pos));
    return rows.map((r) => ({
      pos: r.pos,
      id: r.id,
      body: r.body,
      assertion: {
        credentialId: r.credentialId,
        authenticatorData: r.authenticatorData,
        clientDataJson: r.clientDataJson,
        signature: r.signature,
      },
    }));
  }

  async publishPasskey(credentialId: string | null): Promise<void> {
    await this.db
      .insert(signerPasskey)
      .values({ credentialId })
      .onConflictDoUpdate({
        target: signerPasskey.one,
        set: { credentialId, updatedAt: new Date() },
      });
  }

  async publishLibraryStatus(s: LibraryStatus): Promise<void> {
    const v = {
      holder: s.holder,
      venue: s.venue,
      state: s.state,
      reason: s.reason,
      checkedAt: new Date(s.checked_at),
      request: s.request,
      uid: s.reported?.uid ?? null,
      isMain: s.reported?.is_main ?? null,
      perm: s.reported?.perm ?? null,
      ip: s.reported?.ip ?? null,
      okxLabel: s.reported?.okx_label ?? null,
      acctType: s.reported?.acct_type ?? null,
      env: s.reported?.env ?? null,
      boundStrategy: s.bound?.strategy ?? null,
      boundSlot: s.bound?.slot ?? null,
    };
    await this.db
      .insert(libraryStatus)
      .values({ keyId: s.key_id, ...v })
      .onConflictDoUpdate({ target: libraryStatus.keyId, set: v });
  }

  async publishStatus(state: string, reason: string): Promise<void> {
    await this.db
      .insert(signerStatus)
      .values({ state, reason })
      .onConflictDoUpdate({
        target: signerStatus.one,
        set: { state, reason, updatedAt: new Date() },
      });
  }

  private readonly db: NodePgDatabase;
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
    this.db = drizzle(pool);
  }

  async itemsAfter(pos: number): Promise<StoredItem[]> {
    const rows = await this.db
      .select()
      .from(items)
      .where(gt(items.pos, pos))
      .orderBy(asc(items.pos));
    // Handed to the schema check as one untrusted record, exactly as stored.
    return rows.map((r) => ({
      pos: r.pos,
      record: { id: r.id, body: r.body, signature: r.signature },
    }));
  }

  // Row-level security already limits these rows to this account's own share.
  async keyRequests(): Promise<StoredKeyRequest[]> {
    const rows = await this.db.select().from(keyRequests).orderBy(asc(keyRequests.pos));
    return rows.map((r) => ({
      pos: r.pos,
      id: r.id,
      role: r.role,
      body: r.body,
      envelope: r.envelope,
      assertion: {
        credentialId: r.credentialId,
        authenticatorData: r.authenticatorData,
        clientDataJson: r.clientDataJson,
        signature: r.signature,
      },
    }));
  }

  async deleteKeyRequest(pos: number): Promise<void> {
    await this.db.delete(keyRequests).where(eq(keyRequests.pos, pos));
  }

  async approvalsAfter(pos: number): Promise<StoredApproval[]> {
    const rows = await this.db
      .select()
      .from(approvals)
      .where(gt(approvals.pos, pos))
      .orderBy(asc(approvals.pos));
    return rows.map((r) => ({
      pos: r.pos,
      item: r.item,
      assertion: {
        credentialId: r.credentialId,
        authenticatorData: r.authenticatorData,
        clientDataJson: r.clientDataJson,
        signature: r.signature,
      },
    }));
  }

  async registrationsAfter(pos: number): Promise<StoredRegistration[]> {
    const rows = await this.db
      .select()
      .from(registrations)
      .where(gt(registrations.pos, pos))
      .orderBy(asc(registrations.pos));
    return rows.map((r) => ({
      pos: r.pos,
      id: r.id,
      body: r.body,
      assertion: {
        credentialId: r.credentialId,
        authenticatorData: r.authenticatorData,
        clientDataJson: r.clientDataJson,
        signature: r.signature,
      },
    }));
  }

  async receipts(): Promise<Sealed<ReceiptBody>[]> {
    const rows = await this.db.select().from(receipts).orderBy(asc(receipts.seq));
    return rows.map((r) => ({ id: r.id, body: r.body as ReceiptBody, signature: r.signature }));
  }

  async appendReceipt(r: Sealed<ReceiptBody>): Promise<void> {
    await this.db
      .insert(receipts)
      .values({ seq: r.body.seq, id: r.id, body: r.body, signature: r.signature });
  }

  /** Calls `wake` on every new item or approval; the caller also polls, so a lost one only delays. */
  async listen(wake: () => void): Promise<() => Promise<void>> {
    const client = await this.pool.connect();
    client.on("notification", wake);
    await client.query("LISTEN items");
    await client.query("LISTEN approvals");
    return async () => {
      client.release(true);
    };
  }
}
