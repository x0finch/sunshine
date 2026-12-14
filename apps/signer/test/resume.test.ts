// #48 A4: the signer leaves tighten-only only through a human's passkey-approved resume, held like
// every other approval, once; a halted signer is never resumed this way, and an opening order
// tighten-only stopped is not sent afterwards.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { bodyHash } from "../src/codec.ts";
import { transition } from "xstate";
import {
  resumeMachine,
  SignerResumes,
  type ResumeEvent,
  type ResumeStore,
  type StoredResume,
} from "../src/resume.ts";
import type { Signer } from "../src/signer.ts";
import { DbVault } from "../src/vault.ts";
import { freshStateDb } from "./helpers/state.ts";
import { passkey, world, type World } from "./helpers/world.ts";

const HOLD_MS = 10_000;

class Resumes implements ResumeStore {
  rows: StoredResume[] = [];
  status: [string, string][] = [];
  undos = new Map<string, string>();
  failUndo = false;
  async undone(ids: string[]) {
    return new Set(ids.filter((id) => this.undos.has(id)));
  }
  async recordUndo(id: string, by: string) {
    if (this.failUndo) throw new Error("item store unreachable");
    if (!this.undos.has(id)) this.undos.set(id, by);
  }
  async resumes() {
    return structuredClone(this.rows);
  }
  async publishStatus(state: string, reason: string) {
    this.status.push([state, reason]);
  }
}

let w: World;
let s: Signer;
let store: Resumes;
let resumes: SignerResumes;

const make = () =>
  new SignerResumes({
    store,
    signer: s,
    vault: new DbVault(w.db, () => w.clock.now),
    passkey: passkey.config,
    alerts: { alert: (m) => w.alerts.push(m) },
    now: () => w.clock.now,
    telegram: w.bot,
    holdMs: HOLD_MS,
  });

function request(over: Record<string, unknown> = {}, signedId?: string): string {
  const body = {
    version: 1,
    type: "resume",
    target: "signer",
    from: "tighten_only",
    seen: s.tightenOnly ?? "",
    nonce: `${store.rows.length}`.padStart(32, "0"),
    expires_at: new Date(w.clock.now.getTime() + 10 * 60_000).toISOString().replace(/\.\d+Z$/, "Z"),
    ...over,
  };
  const id = bodyHash(body);
  store.rows.push({
    pos: store.rows.length + 1,
    id,
    body,
    assertion: passkey.approve(signedId ?? id),
  });
  return id;
}

const later = (ms: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + ms);
};

beforeEach(async () => {
  w = await world();
  const first = w.signer();
  await first.start();
  const first_open = w.open();
  w.approve(first_open);
  await first.tick();
  // A signer that finds receipts but no state of its own only tightens.
  w.db = await freshStateDb();
  s = w.signer();
  await s.start();
  if (s.tightenOnly === null) throw new Error("the restarted signer should be in tighten-only");
  store = new Resumes();
  resumes = make();
});

describe("a resume of the signer", () => {
  it("is held, then leaves tighten-only once, and says so to the console", async () => {
    const id = request();
    await resumes.tick();
    expect(s.tightenOnly).toMatch(/lost/);
    expect(resumes.holds(id)).toBe(true);
    expect(store.status.at(-1)).toEqual(["tighten_only", s.tightenOnly]);
    later(HOLD_MS);
    await resumes.tick();
    expect(s.tightenOnly).toBeNull();
    expect(store.status.at(-1)).toEqual(["normal", ""]);
  });

  it("acts once: undone, it is spent, also for a restarted signer reading it again", async () => {
    const id = request();
    await resumes.tick();
    await w.tap("undo", id);
    await resumes.tick();
    expect(resumes.holds(id)).toBe(false);
    // The same row read again, here and after a restart (same database): never held again.
    await resumes.tick();
    expect(resumes.holds(id)).toBe(false);
    resumes = make();
    await resumes.tick();
    later(HOLD_MS);
    await resumes.tick();
    expect(resumes.holds(id)).toBe(false);
    expect(s.tightenOnly).toMatch(/lost/);
  });

  it("is undone from the console during its hold, and tighten-only stays", async () => {
    const id = request();
    await resumes.tick();
    store.undos.set(id, "console");
    await resumes.tick();
    expect(resumes.holds(id)).toBe(false);
    later(HOLD_MS);
    await resumes.tick();
    expect(s.tightenOnly).toMatch(/lost/);
  });

  it("records an undo in Telegram, so the console stops counting down", async () => {
    const id = request();
    await resumes.tick();
    await w.tap("undo", id);
    await resumes.tick();
    expect(store.undos.get(id)).toBe("telegram");
  });

  it("is undone in Telegram even when the undo cannot be recorded, and says so", async () => {
    const id = request();
    store.failUndo = true;
    await resumes.tick();
    await w.tap("undo", id);
    await resumes.tick();
    expect(resumes.holds(id)).toBe(false);
    expect(w.alerts.some((a) => a.includes("undo not recorded"))).toBe(true);
    later(HOLD_MS);
    await resumes.tick();
    expect(s.tightenOnly).toMatch(/lost/);
  });

  it.each([
    ["unsigned", () => request({}, "ab".repeat(32))],
    ["for another reason", () => request({ seen: "receipts were rewritten" })],
    ["too long", () => request({ expires_at: "2026-12-08T09:30:00Z" })],
    [
      "for the engine",
      () => request({ target: "engine", strategy: "SmaStrike-001", from: "HALTED" }),
    ],
  ])("is refused when %s, and tighten-only stays", async (_, make) => {
    make();
    await resumes.tick();
    later(HOLD_MS);
    await resumes.tick();
    expect(s.tightenOnly).toMatch(/lost/);
    expect(w.alerts.at(-1)).toMatch(/resume .*: refused/);
  });

  it("passes over old requests without a word, also after a restart", async () => {
    request({ expires_at: "2026-12-08T08:59:00Z" });
    request({}, "ab".repeat(32));
    later(60 * 60_000);
    w.db = await freshStateDb();
    s = w.signer();
    await s.start();
    resumes = make();
    const alerts = w.alerts.length;
    await resumes.tick();
    later(HOLD_MS);
    await resumes.tick();
    expect(w.alerts.slice(alerts)).toEqual([]);
    expect(s.tightenOnly).toMatch(/lost/);
  });

  it("alerts a request without an expiry once, also after used marks are pruned", async () => {
    request({ expires_at: undefined });
    await resumes.tick();
    expect(w.alerts.filter((m) => /does not match the contract/.test(m))).toHaveLength(1);
    const vault = new DbVault(w.db, () => w.clock.now);
    const soon = new Date(w.clock.now.getTime() + 60_000).toISOString();
    await vault.markUsed("ab".repeat(32), soon);
    later(2 * 60 * 60_000);
    // The next mark drops every mark that has expired by now.
    await vault.markUsed("cd".repeat(32), new Date(w.clock.now.getTime() + 60_000).toISOString());
    expect(await vault.used("ab".repeat(32))).toBe(false);
    resumes = make();
    await resumes.tick();
    expect(w.alerts.filter((m) => /does not match the contract/.test(m))).toHaveLength(1);
  });

  it("never resumes a halted signer", async () => {
    s.halted = "receipt 0: bad signature or id";
    request();
    await resumes.tick();
    expect(w.alerts.at(-1)).toMatch(/halted/);
    expect(store.status.at(-1)?.[0]).toBe("halted");
  });

  it("does not send an open that tighten-only stopped", async () => {
    const open = w.open();
    w.approve(open);
    await s.tick();
    const before = w.statuses(open);
    const placedBefore = w.venue.placed();
    expect(before.at(-1)).not.toBe("sent");
    request();
    await resumes.tick();
    later(HOLD_MS);
    await resumes.tick();
    expect(s.tightenOnly).toBeNull();
    later(HOLD_MS);
    await s.tick();
    expect(w.statuses(open)).toEqual(before);
    expect(w.venue.placed()).toEqual(placedBefore);
  });
});

describe("a resume request's machine", () => {
  // Every way a request can go: each ends in a final state, marked used once (refuse or end).
  const paths: ResumeEvent[][] = [
    [{ type: "REFUSED", reason: "expired" }],
    [{ type: "VERIFIED" }, { type: "RELEASE" }],
    [{ type: "VERIFIED" }, { type: "UNDO", where: "Telegram" }],
    [{ type: "VERIFIED" }, { type: "UNDO", where: "the console" }],
    [{ type: "VERIFIED" }, { type: "EXPIRE" }],
    [{ type: "VERIFIED" }, { type: "DECLINE", reason: "the signer is halted" }],
  ];
  it.each(paths.map((p) => [p.map((e) => e.type).join(" > "), p] as const))(
    "%s ends once",
    (_, path) => {
      let state = resumeMachine.resolveState({ value: "received" });
      const ends: string[] = [];
      for (const event of path) {
        const [next, actions] = transition(resumeMachine, state, event);
        state = next;
        ends.push(
          ...actions.filter((a) => a.type === "end" || a.type === "refuse").map((a) => a.type),
        );
      }
      expect(state.status).toBe("done");
      expect(ends).toHaveLength(1);
      // Nothing moves a request that ended.
      const [after, more] = transition(resumeMachine, state, { type: "RELEASE" });
      expect([after.value, more.length]).toEqual([state.value, 0]);
    },
  );
});
