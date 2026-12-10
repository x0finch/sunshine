/** The apps that verify approval signatures; both take the same passkey. */
export const VERIFIERS = ["sunshine-engine", "sunshine-signer"] as const;

export interface ApprovalPasskey {
  credentialId: string;
  publicKeySpki: string;
  rpId: string;
  origin: string;
}

/**
 * The commands a human runs to give the verifiers this passkey. The values are base64url and
 * a host name, so single quotes need no escaping; anything else is refused rather than quoted.
 */
export function approvalPasskeyCommands(passkey: ApprovalPasskey): string {
  const value = JSON.stringify(passkey);
  if (value.includes("'")) throw new Error("unexpected quote in the passkey");
  return VERIFIERS.map((app) => `fly secrets set -a ${app} APPROVAL_PASSKEY='${value}'`).join("\n");
}
