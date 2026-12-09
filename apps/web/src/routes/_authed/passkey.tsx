import { Button } from "@sunshine/ui/components/motion/button";
import { startRegistration } from "@simplewebauthn/browser";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Row, Rows, Title } from "@/components/rows";
import { errorText } from "@/lib/error-text";

export const Route = createFileRoute("/_authed/passkey")({
  head: () => ({ meta: [{ title: "通行密钥 · Sunshine" }] }),
  component: Passkey,
});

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
      if (!r.response.publicKey) throw new Error("此浏览器未返回公钥");
      setResult({ credentialId: r.id, publicKey: r.response.publicKey });
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <>
      <Title as="h1">审批用的通行密钥 (Passkey)</Title>
      <Button onClick={() => void create()}>创建通行密钥</Button>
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
