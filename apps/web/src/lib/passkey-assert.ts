import { startAuthentication } from "@simplewebauthn/browser";
import { hexToBase64Url } from "./item-hash";

/** The human's passkey over exactly this id: the challenge is the id's 32 bytes. */
export async function assertOver(idHex: string) {
  const r = await startAuthentication({
    optionsJSON: {
      challenge: hexToBase64Url(idHex),
      rpId: location.hostname,
      userVerification: "required",
      timeout: 60_000,
    },
  });
  return {
    credentialId: r.id,
    authenticatorData: r.response.authenticatorData,
    clientDataJson: r.response.clientDataJSON,
    signature: r.response.signature,
  };
}
