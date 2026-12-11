// A human's close and pause requests (#72), built and hashed in this browser before the passkey
// signs their id (contracts/schemas/close_request.schema.json, pause_request.schema.json). The
// signer and the supervisor each verify the passkey themselves and hold the request; the console
// only stores it, and stores an undo without a signature.
import { instrumentName } from "./run-board";
import { itemHash } from "./item-hash";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration-v2";

export type ClosePosition = {
  instrument: string;
  side: "long" | "short";
  contracts: string;
};

export type CloseRequestBody = {
  version: 1;
  type: "close_request";
  strategy: string;
  positions: ClosePosition[];
  nonce: string;
  expires_at: string;
};

export type PauseRequestBody = {
  version: 1;
  type: "pause_request";
  strategy: string;
  action: "pause" | "resume";
  nonce: string;
  expires_at: string;
};

export interface Signed<B> {
  id: string;
  body: B;
}

/**
 * The positions as the page shows them, in the form the close request names: one per
 * instrument, its side from the sign, never zero contracts.
 */
export function closePositions(positions: { instrument: string; contracts: string }[]) {
  return positions
    .filter((p) => Number(p.contracts) !== 0)
    .map((p): ClosePosition => ({
      instrument: instrumentName(p.instrument),
      side: p.contracts.trim().startsWith("-") ? "short" : "long",
      contracts: p.contracts.trim().replace(/^[-+]/, ""),
    }));
}

export async function buildCloseRequest(
  strategy: string,
  positions: { instrument: string; contracts: string }[],
  fresh: Fresh = {},
): Promise<Signed<CloseRequestBody>> {
  const body: CloseRequestBody = {
    version: 1,
    type: "close_request",
    strategy,
    positions: closePositions(positions),
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}

export async function buildPauseRequest(
  strategy: string,
  action: "pause" | "resume",
  fresh: Fresh = {},
): Promise<Signed<PauseRequestBody>> {
  const body: PauseRequestBody = {
    version: 1,
    type: "pause_request",
    strategy,
    action,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}

/** A request the console has stored and its hold, as the run page shows it. */
export interface HeldRequest {
  id: string;
  kind: "close" | "pause" | "resume" | "engine_resume";
  /** When the console stored it. */
  at: string;
  undone: boolean;
}

/** Seconds of the hold left for a request stored at `at`; 0 once it has ended. */
export function holdLeft(at: string, holdSecs: number, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(at) + holdSecs * 1000 - now) / 1000));
}
