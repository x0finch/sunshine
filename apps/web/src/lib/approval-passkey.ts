export interface ApprovalPasskey {
  credentialId: string;
  publicKeySpki: string;
  rpId: string;
  origin: string;
}

/** The value of `APPROVAL_PASSKEY`, the same on the engine and the signer. */
export function approvalPasskeyValue(passkey: ApprovalPasskey): string {
  const { credentialId, publicKeySpki, rpId, origin } = passkey;
  return JSON.stringify({ credentialId, publicKeySpki, rpId, origin });
}

/** What a verifier said about its approval passkey at start; null when it has not said. */
export type PasskeyReport = { credentialId: string | null } | null;

export function reportText(r: PasskeyReport): string {
  if (r === null) return "未知";
  return r.credentialId ?? "未设置";
}

export function passkeyState(engine: PasskeyReport, signer: PasskeyReport): string {
  if (engine === null || signer === null) return "未知";
  if (engine.credentialId === null && signer.credentialId === null) return "未设置";
  if (engine.credentialId === signer.credentialId) return "已设置";
  return "不一致";
}
