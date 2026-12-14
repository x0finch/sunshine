// A human's resume of the signer from tighten-only, built and hashed in this browser before the
// passkey signs its id (contracts/schemas/resume.schema.json). It names the reason the page
// showed, so the signer refuses it once that has changed. The engine keeps no trading state of
// its own since #86, so the signer is the one thing resumed.
import { itemHash } from "./item-hash";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration";

export type ResumeBody = {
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
