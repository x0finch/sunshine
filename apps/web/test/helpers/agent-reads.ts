// The databases as the console's human pages read them: manifests and code bundles by hash, the
// strategy list and enable requests. Records are
// stored as given, so a test can also store a tampered one. Each is kept under the path it
// is named by, so a test can replace one record without knowing how it is stored.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import canonicalize from "canonicalize";
import type { Reads } from "@/lib/server/manifests";

const vector = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../../contracts/vectors/${name}`, import.meta.url), "utf8"),
  );

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const hashOf = (record: unknown) => sha256(canonicalize(record) ?? "");

const MANIFESTS = vector("manifest.json");
export const BUNDLE = vector("code_bundle.json").valid[0].bundle as {
  version: 1;
  type: "code_bundle";
  files: Record<string, string>;
};
export const ITEM_KEY = vector("registration.v3.json").valid[0].registration.body
  .item_public_key as string;
export const AGENT = "agt_0123456789abcdef01234567";

type AnyManifest = Record<string, any>;

export function hosted(over: AnyManifest = {}): AnyManifest {
  return { ...MANIFESTS.valid[0].manifest, ...over };
}

export function remote(over: AnyManifest = {}): AnyManifest {
  return { ...MANIFESTS.valid[1].manifest, ...over };
}

const SOURCES = vector("source_manifest.json");

/** A data source's manifest: read on a schedule, holding no key. */
export function source(over: AnyManifest = {}): AnyManifest {
  return { ...SOURCES.valid[0].manifest, ...over };
}

export class MemoryReads {
  private records = new Map<string, unknown>();
  private rows: AnyManifest[] = [];
  private requests: AnyManifest[] = [];
  /** Each strategy's manifest hashes in the order they were stored: v1 first. */
  private order = new Map<string, string[]>();

  put(path: string, body: unknown): void {
    this.records.set(path, body);
  }

  private got<T>(path: string): Promise<T> {
    return Promise.resolve((this.records.get(path) ?? null) as T);
  }

  private versionsOf(strategy: string): string[] {
    return this.order.get(strategy) ?? [];
  }

  /** What the console's pages are given to read. */
  readonly reads: Reads = {
    strategies: () => Promise.resolve(this.rows as any),
    strategy: async (id) => {
      const row = await this.got<any>(`/v1/strategies/${id}`);
      // A strategy's versions are listed in the order they were submitted.
      if (row === null || !Array.isArray(row.versions) || row.versions.length > 0) return row;
      return { ...row, versions: this.versionsOf(id).map((hash) => ({ hash, approved: false })) };
    },
    manifest: (hash) => this.got<any>(`/v1/manifests/${hash}`),
    content: (_kind, hash) => this.got<any>(`/v1/code-bundles/${hash}`),
    // Newest first; only a request for its strategy's newest version is still open.
    enableRequests: () =>
      Promise.resolve(
        this.requests.map((r) => {
          const versions = this.versionsOf(r.strategy);
          const at = versions.indexOf(r.manifest);
          return {
            ...r,
            latest: at !== -1 && at === versions.length - 1,
            version: at === -1 ? null : at + 1,
            newest:
              versions.length === 0
                ? null
                : { manifest: versions.at(-1), version: versions.length },
          };
        }) as any,
      ),
    names: () =>
      Promise.resolve(
        Object.fromEntries(
          [...this.order].map(([strategy, hashes]) => {
            const newest = this.records.get(`/v1/manifests/${hashes.at(-1)}`) as any;
            return [strategy, { name: newest?.body?.title ?? strategy, newest: hashes.length }];
          }),
        ),
      ),
  };

  /** Stores a manifest and returns its hash. */
  manifest(m: AnyManifest): string {
    const hash = hashOf(m);
    const versions = this.versionsOf(m.id);
    if (!versions.includes(hash)) this.order.set(m.id, [...versions, hash]);
    this.put(`/v1/manifests/${hash}`, {
      hash,
      strategy: m.id,
      body: m,
      submittedBy: AGENT,
      submittedAt: "2026-12-09T08:00:00+00:00",
    });
    return hash;
  }

  bundle(b: unknown): string {
    const hash = hashOf(b);
    this.put(`/v1/code-bundles/${hash}`, b);
    return hash;
  }

  /** The strategy as the strategy list holds it; `approved` is the hash it says was last approved. */
  strategy(m: AnyManifest, over: AnyManifest = {}): void {
    const row = {
      id: m.id,
      kind: "agent",
      agent: AGENT,
      approvedManifest: null,
      itemPublicKey: ITEM_KEY,
      enabled: false,
      running: false,
      state: { state: "draft" },
      ...over,
    };
    this.rows = [...this.rows.filter((s) => s.id !== m.id), row];
    this.put(`/v1/strategies/${m.id}`, {
      ...row,
      versions: [],
      ...over,
    });
  }

  asked(m: AnyManifest, over: AnyManifest = {}): void {
    this.requests.unshift({
      pos: this.requests.length + 1,
      strategy: m.id,
      manifest: hashOf(m),
      requestedBy: AGENT,
      requestedAt: "2026-12-09T08:01:00+00:00",
      live: false,
      ...over,
    });
  }

  /** An agent's whole submission of a hosted version. */
  propose(m: AnyManifest, bundle: unknown = BUNDLE): string {
    this.bundle(bundle);
    this.asked(m);
    return this.manifest(m);
  }
}
