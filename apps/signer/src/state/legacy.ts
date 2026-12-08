// The one-time move from state.json and vault.json into the signer's own database. Runs only on
// an empty database; the files are then renamed, never deleted, and nothing reads them again.
import { existsSync, readFileSync, renameSync } from "node:fs";
import type { ChainHead } from "../chain.ts";
import type { Change, RegistryEntry, StateDb, VaultEntry } from "./db.ts";

interface StateFile {
  head?: ChainHead | null;
  nonces?: Record<string, number>;
  waiting?: string[];
  placing?: string[];
  tightenOnly?: string | null;
  registry?: Record<string, RegistryEntry>;
  registrationPos?: number;
}

interface VaultFile {
  keys?: Record<string, { key: { iv: string; ct: string } } & Omit<VaultEntry, "iv" | "ct">>;
  used?: Record<string, string>;
}

export interface LegacyPaths {
  state?: string | undefined;
  vault?: string | undefined;
}

/** Imports what exists and says what it did, or null when there was nothing to do. */
export async function importLegacy(db: StateDb, paths: LegacyPaths): Promise<string | null> {
  const present = [paths.state, paths.vault].filter(
    (p): p is string => p !== undefined && p !== "" && existsSync(p),
  );
  if (present.length === 0) return null;
  if (!(await db.empty())) {
    return `${present.join(", ")} ignored: the signer's database is not empty`;
  }
  const state = read<StateFile>(paths.state);
  const vault = read<VaultFile>(paths.vault);
  const change: Change = {};
  if (state !== null) {
    change.meta = {
      head: state.head ?? null,
      tightenOnly: state.tightenOnly ?? null,
      registrationPos: state.registrationPos ?? 0,
      rebuild: { waiting: state.waiting ?? [], placing: state.placing ?? [] },
    };
    change.nonces = state.nonces ?? {};
    change.registry = state.registry ?? {};
  }
  const keys = Object.fromEntries(
    Object.entries(vault?.keys ?? {}).map(([subaccount, e]) => [
      subaccount,
      {
        iv: e.key.iv,
        ct: e.key.ct,
        fingerprint: e.fingerprint,
        request: e.request,
        storedAt: e.storedAt,
      },
    ]),
  );
  await db.importLegacy(change, keys, vault?.used ?? {});
  for (const p of present) renameSync(p, `${p}.imported`);
  return `imported ${present.join(", ")} (renamed to *.imported)`;
}

function read<T>(path: string | undefined): T | null {
  if (path === undefined || path === "" || !existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
