// The signer's own storage (a Fly volume): only what the item store must not be trusted for.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ChainHead } from "./chain.ts";

export interface LocalState {
  /** The last receipt this signer wrote; a chain that ends before it lost its tail. */
  head: ChainHead | null;
  /** The next nonce each strategy may use. */
  nonces: Record<string, number>;
  /** Items that passed their checks and wait for approval; their nonce is already spent. */
  waiting: string[];
  /** Items handed to the venue whose outcome no receipt records yet: ask, never resend blind. */
  placing: string[];
  /** Set when the signer may only reduce risk; cleared only by a human's approval. */
  tightenOnly: string | null;
  /** Strategies a human put live (key as hex) or took off (null); over the deploy config. */
  registry: Record<string, { publicKey: string; subaccount: string } | null>;
  /** The last registration read from the item store; each is acted on once. */
  registrationPos: number;
}

export function emptyState(): LocalState {
  return {
    head: null,
    nonces: {},
    waiting: [],
    placing: [],
    tightenOnly: null,
    registry: {},
    registrationPos: 0,
  };
}

export interface Local {
  load(): LocalState | null;
  save(state: LocalState): void;
}

export class LocalFile implements Local {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  load(): LocalState | null {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return { ...emptyState(), ...(JSON.parse(text) as Partial<LocalState>) };
  }

  save(state: LocalState): void {
    writeAtomic(this.path, JSON.stringify(state));
  }
}

/** Write, flush, then rename, so a crash leaves either the old file or the new one. */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  const dir = openSync(dirname(path), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}
