import { Button } from "@sunshine/ui/components/motion/button";
import { startRegistration } from "@simplewebauthn/browser";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Row, Rows } from "@/components/rows";

export const Route = createFileRoute("/_authed/passkey")({ component: Passkey });

const random = () => {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

// Creates the approval passkey. Its public key goes into the signer's deploy config by hand;
// nothing here registers it anywhere, so this page cannot change who may approve.
function Passkey() {
  const [result, setResult] = useState<{ credentialId: string; publicKey: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = async () => {
    setError(null);
    try {
      const r = await startRegistration({
        optionsJSON: {
          challenge: random(),
          rp: { id: location.hostname, name: "Sunshine approvals" },
          user: { id: random(), name: "approver", displayName: "Approver" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          attestation: "none",
        },
      });
      if (!r.response.publicKey) throw new Error("This browser did not return the public key.");
      setResult({ credentialId: r.id, publicKey: r.response.publicKey });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    }
  };
  return (
    <>
      <h1 className="text-lg font-semibold">Approval passkey</h1>
      <Button onClick={() => void create()}>Create passkey</Button>
      {result && (
        <Rows>
          <Row label="credentialId" mono>
            {result.credentialId}
          </Row>
          <Row label="publicKeySpki" mono>
            {result.publicKey}
          </Row>
        </Rows>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </>
  );
}
