// A human's resume, built and hashed in this browser before the passkey signs its id
// (contracts/schemas/resume.schema.json). It names the state and reason the page showed, so the
// engine or the signer refuses it once either has changed.
import { itemHash } from "./item-hash";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration-v2";

export type ResumeBody =
  | {
      version: 1;
      type: "resume";
      target: "engine";
      strategy: string;
      from: "HALTED" | "REDUCING";
      seen: string;
      nonce: string;
      expires_at: string;
    }
  | {
      version: 1;
      type: "resume";
      target: "signer";
      from: "tighten_only";
      seen: string;
      nonce: string;
      expires_at: string;
    };

export interface Resume {
  id: string;
  body: ResumeBody;
}

export async function buildEngineResume(
  strategy: string,
  from: "HALTED" | "REDUCING",
  seen: string,
  fresh: Fresh = {},
): Promise<Resume> {
  const body: ResumeBody = {
    version: 1,
    type: "resume",
    target: "engine",
    strategy,
    from,
    seen,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}

export async function buildSignerResume(seen: string, fresh: Fresh = {}): Promise<Resume> {
  const body: ResumeBody = {
    version: 1,
    type: "resume",
    target: "signer",
    from: "tighten_only",
    seen,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}
